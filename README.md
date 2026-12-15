# `@getonlane/mcp-payments`

AP2 payments for any MCP server. The merchant signs a cart, the buyer signs an
open payment mandate in a wallet, the processor holds and bills within it, and
the merchant emits billing events and closes the checkout.

```bash
npm install @getonlane/mcp-payments
```

## Repository structure

| Path | Contents |
| --- | --- |
| [`PROVIDERS.md`](./PROVIDERS.md) | Wallet and payment processor registry, supported auth schemes, and PR checklist for listing new providers |
| [`examples/`](./examples/) | Runnable examples: [`paid-tool`](./examples/paid-tool/), [`multi-tool-cart`](./examples/multi-tool-cart/), [`mcp-use-paid-tool`](./examples/mcp-use-paid-tool/), [`sandbox-server`](./examples/sandbox-server/), and [`custom-processor`](./examples/custom-processor/) |
| [`templates/`](./templates/) | Ready-to-copy starter projects: [`mcp-use-server`](./templates/mcp-use-server/), [`oauth-client-server`](./templates/oauth-client-server/), [`rec-court-mcp`](./templates/rec-court-mcp/), and [`multi-service-processor`](./templates/multi-service-processor/) |
| [`packages/mcp-payments/src/`](./packages/mcp-payments/src/) | `@getonlane/mcp-payments` merchant SDK and conformance harness (`bin/`, `src/`) |
| [`packages/mcp-payments-proto/`](./packages/mcp-payments-proto/) | `@getonlane/mcp-payments-proto` wire contract (`.proto` schemas in `proto/` and generated TypeScript stubs in `src/`) |

- Every config takes one API key of a processor. The processor is any
  provider entry that you pass (section 8), Lane Pay by default, and it fixes
  the store, the issuer keys and its host. The wallets are the entries that
  you pass in `wallets`, Lane's by default. You choose the way to sign: the
  processor's signer, your `signingKeys`, or your `signer` hook.
- The record is a thin client: each operation hashes what stays with you and
  makes one call to an `mcp_payments.processor.v1` service of Lane over Connect
  (section 7). With your signer, Lane prepares each mandate, and the SDK
  checks its claims against your call and signs it locally before it sends
  the JWS back to Lane.
- The SDK serves no HTTP route, wraps no handler and reads no MCP request.
  Four packages run at run time: `@bufbuild/protobuf`, `@connectrpc/connect`,
  `@connectrpc/connect-web` and `jose`.
- Operations are methods of a client bound to one actor: `lane.as(caller)`,
  `lane.fromContext(ctx)` or `lane.asMerchant()`. The client resolves the actor
  once, on its first operation.

## 1. Quickstart (Managed mode)

The Lane server reads sandbox or live from the API key; the client holds no
environment. `resolveCaller` reads the caller from the request context that
`lane.fromContext(extra)` receives. An operation without a caller is refused
with `ap2_caller_unauthenticated`. Build the caller from the verified claims of
the request token: `sub` is the user, and Lane gives each `sub` its own carts
and checkouts. Optional `clientResource` is the calling AI agent's canonical
HTTPS resource URL (for example its Client ID Metadata Document URL) so Lane and
your server can track which agent initiated each checkout and billing event;
never pass the bearer token as `sub` or `clientResource`.

```ts
import {
  createLanePayments,
  defineLineItem,
  FixedPrice,
  VariablePrice,
} from '@getonlane/mcp-payments';

const lane = createLanePayments({
  // Automatically reads LANE_CLIENT_ID and LANE_CLIENT_SECRET from process.env when omitted,
  // or pass clientId and clientSecret explicitly per server:
  // clientId: process.env.LANE_CLIENT_ID,
  // clientSecret: process.env.LANE_CLIENT_SECRET,
  resource: new URL('https://reports.acme.example/mcp'),
  resolveCaller: (extra) => callerFromAuth(extra),
});

// 1. Simple fixed-price paid tool (integer cents or price.fixed(...), plain string/JSON returns).
const reportInput = z.object({ticker: z.string()});
const report = lane.paidTool(
  {
    name: 'generate_report',
    inputSchema: z.toJSONSchema(reportInput),
    price: 500,
  },
  async (args: {ticker: string}) => buildReport(args.ticker),
);
server.registerTool('generate_report', {inputSchema: reportInput}, report);

// 2. Flexible metered tool with ctx.startBillingSession and ctx.chargeStep.
const screen = lane.tool(
  {
    name: 'screen_tickers',
    billingSession: (args: {session_id: string; tickers: string[]}) => `screen:${args.session_id}`,
  },
  async (args: {session_id: string; tickers: string[]}, ctx) => {
    await ctx.startBillingSession({
      item: 'screened-ticker',
      price: price.variable('25 cents per ticker', {quoteCents: 1000}),
    });
    const rows = [];
    for (const ticker of args.tickers) {
      const {value} = await ctx.chargeStep(ticker, 25, () => screenOne(ticker));
      rows.push(value);
    }
    return rows.join('\n');
  },
);
```

`lane.paidTool` is the simple abstraction for fixed-price tools (`price` in
integer cents or `FixedPrice`). The first call answers `payment_required` with
a `checkout_id` and approval URL without running the handler. After buyer
approval, the retry runs the handler, normalizes plain string or JSON returns
to `McpToolResult`, bills the fixed line, closes with delivery proof, and
cancels on error.

`lane.tool` is the flexible tool wrapper for everything else: variable/metered
pricing, recurring subscriptions, budget-only envelopes, discounts, auctions,
and multi-tool billing sessions. The handler controls the unified
`BillingSession` handle (`ctx.session`, swappable via `ctx.setSessionId` /
`ctx.setCheckoutId`), stages line items (`ctx.emitLineItem`), inspects status
(`ctx.sessionStatus`), starts or resumes payment on demand
(`ctx.startBillingSession({ ..., autoClose? })`), runs metered loops with
deterministic idempotency keys (`ctx.chargeStep`), adjusts variable pricing
(`ctx.updatePricing`), and settles (`ctx.close`, `ctx.cancel`, `ctx.reverse`).
`ctx.startBillingSession`, `ctx.emitCharge`, `ctx.chargeStep`, and
`ctx.updatePricing` throw `PaymentNotAdmitted` when approval or reauthorization
is needed, and `lane.tool` catches it and returns the MCP handoff or refusal.
Explicit `billingSession` selectors and `createLanePayments({resolveBillingSession})`
fail closed and never fall through to untrusted `args.session_id`; zero-config
tools without a selector fall back to `args.session_id` / `args.sessionId`,
`Mcp-Session-Id`, and `args.checkout_id` / `args.checkoutId`.

```ts
const FLIGHT = defineLineItem({id: 'flight', title: 'Round-trip flight'});

// Any tool can stage line items onto the billing session without requesting payment.
const addFlight = lane.tool<{session_id?: string; route: string; price_cents: number}>(
  {name: 'add_flight'},
  async (args, ctx) => {
    const session = await ctx.emitLineItem({
      item: FLIGHT,
      price: price.fixed(args.price_cents),
      reason: args.route,
    });
    return {due_now_cents: session.dueNowCents, items: session.lineItems.length};
  },
);

// Inspect staged line items and checkout lifecycle state at any time.
const viewSession = lane.tool<{session_id?: string}>(
  {name: 'view_billing_session'},
  async (_args, ctx) => {
    const state = await ctx.sessionStatus();
    return {session_id: state.sessionId, status: state.status, due_now_cents: state.session.dueNowCents};
  },
);

// Start and capture all staged line items with ctx.startBillingSession({ autoClose: true }).
const checkoutTrip = lane.tool<{session_id?: string}>(
  {name: 'checkout_trip'},
  async (_args, ctx) => {
    const paid = await ctx.startBillingSession({autoClose: true});
    return `Booked trip (checkout ${paid.checkoutId}).`;
  },
);
```

See [`examples/multi-tool-cart/`](./examples/multi-tool-cart/) for the full runnable server.

`emitCharge({sessionId, …})` opens the checkout of a billing session on its
first charge, so `startBillingSession` is optional. Call
`startBillingSession({tool, args, sessionId, …})` at the top of a handler for a
tool that must not start unpaid, or that binds the approval to its exact
arguments under a billing session id that you set. The `sessionId` and the
`sub` of the caller name the one checkout of the purchase. A changed purchase
needs a new `sessionId`.

`proofHash` makes the close a delivery; `lane.paidTool` hashes the output of
the handler. Hash evidence that you keep, such as
the tool output or a tracking number, with `computeProofHash`. To contest a
dispute, return the same evidence from the `dispute.evidence_requested` handler
of `webhooks.on`, and call `lane.webhooks.handle({rawBody, headers})` from
your webhook route. Lane signs each webhook by
[Standard Webhooks](https://www.standardwebhooks.com) 1.0.0: the
`webhook-id`, `webhook-timestamp` and `webhook-signature` headers over
`id.timestamp.body`, with a `whsec_` secret and 300 seconds of tolerance. The
body is the `{type, timestamp, data}` envelope. Make each handler idempotent
on the `webhook-id`, its second argument. During a secret rotation, pass both
secrets as an array.
JSON evidence must be plain JSON: `computeProofHash` hashes its RFC 8785
canonical text, the bytes that the dispute sends, and throws `TypeError` that
names the path of a `Date`, a `Map`, `undefined` or another value that is not
JSON.

## 2. Cart lines and prices

Each cart line carries one `price`, an instance of `FixedPrice`, `VariablePrice`,
`RecurringPrice`, or `DiscountPrice`. Every amount is integer cents of USD: Lane
prices every cart in USD, and no option sets a currency.

| Class (`type`) | Fields | How it bills |
|---|---|---|
| `FixedPrice` (`fixed`) | `amount_cents` | `close` bills it if no charge did |
| `VariablePrice` (`variable`) | `billing_terms`, `quote_cents?`, `rate?`, `estimated_units?` | `emitCharge({lineItemId, amountCents})` or structured `usage` with `rate`; call `updatePricing` to revise quotes without charging |
| `RecurringPrice` (`recurring`) | `amount_cents`, `frequency`, `quote_cents?` | `emitCharge({lineItemId})` derives `EmitSubscription` and starts it; the processor bills each period |
| `DiscountPrice` (`discount`) | `amount_cents` (`<= -1`) | Paired with `new DiscountLineItem({id, title, appliesToLineItemId})` to reduce a target line |

The constructor takes the fields without `type`, for example
`new FixedPrice({amount_cents: 500})`, and throws `RangeError` for a price that
breaks a rule below. A constructed price is valid and frozen. A plain object is
not a `LineItemPrice` and does not typecheck.

`billing_terms` is plain text of 1 to 280 characters that the wallet shows the
buyer, for example `"$0.20 per GPU minute, billed as used"`. It is in the signed
cart and in its `cart_hash`. A charge on an unrated `variable` line carries the
amount; a rated `variable` line with `rate` computes the amount from structured
`usage` (`{quantity, unit}`).

`quote_cents` is your estimate of what the line will bill: for a `variable` line,
the usage you expect; for a `recurring` line, the periods over its expected term.
A quote caps no charge and limits no period.

### A stored price: `priceId`

A line can name a price that you created in the Lane console in place of an
inline `price`. Give the id of the catalog product in `lineItemId` and the id of
the price in `priceId`. Give exactly one of `price` and `priceId`.

```ts
await lane.fromContext(extra).billingSession(sessionId).add({
  lineItemId: 'prod_01JD8Q4R6S0T2V4X6Z8B0D2F4H',
  priceId: 'price_01JD8Q4R6S0T2V4X6Z8B0D2F4J',
  quantity: 2,
});
```

Lane bills the unit amount of the price for each unit of `quantity`, as a fixed
price. The price must be active, must belong to that product, and must be in the
environment of your API key: a sandbox key reads sandbox prices. Lane refuses an
unknown or inactive price with `ap2_product_unavailable`, and the message tells
you which price to use. The amount of a stored price never changes. To change a
price, create a new price in the console and deactivate the old one.

A product that you create in the console is owned by the console.
`lane.lineItems.sync` leaves it unchanged, never archives it, and names its id in
`refusedLineItemIds` when your code sends the same id. When such a product has
an active price, a line for it must give the `priceId`: Lane refuses an inline
`price`. A product that your code syncs keeps its inline prices.

Lane records the price on the signed line as `extensions.lane_price`, with the
`id` and the `unit_amount`, and checks it again when the checkout opens. A cart
whose price you deactivated, or whose product you archived, opens no checkout.

With `self_managed` signing the SDK cannot read a stored price, so it cannot
check the amount that Lane prepared. It throws `TypeError` for a `priceId` line
and signs no prepared cart that holds one. Give the line an inline `price`, or
use the `managed` signer.

The signed `CartMandate` carries `maximum_total_cents`, which the buyer approves
as the budget. For line-item carts, Lane computes `predicted_budget_cents` when
the cart freezes: the sum of `amount_cents` of each `fixed` line, `quote_cents`
of each `variable` line (0 without a quote), `quote_cents` of each `recurring`
line (one period, `amount_cents`, without a quote), and negative `discount`
lines. Pass `budgetCents` to set a higher budget ceiling or to open a
budget-only checkout with no line items. The processor holds the budget: a charge
or a period that passes it answers `reauthorization_required`.
Each price derives `quotedCents`, what the line counts toward the predicted
budget, and `dueNowCents`: the fixed amount, the first period of a recurring
line, or 0 for a variable line. `checkout.cart.dueNowCents` and
`checkout.cart.maximum_total_cents` sum them. Each `BillingSession` call answers
the `BillingSessionSnapshot`: its `lineItems`, `predictedBudgetCents`, and `dueNowCents`. A
`Checkout` also derives `cart`, `expiresAt` and `proofHash`. No wire field
carries a camelCase derived field.

## 3. A checkout from start to close

```ts
import {
  computeProofHash,
  FixedPrice,
  RecurringPrice,
  VariablePrice,
} from '@getonlane/mcp-payments';

const buyer = lane.fromContext(extra);
const payment = await buyer.startBillingSession({
  tool: 'start_plan',
  sessionId: args.session_id,
  args,
  lineItems: [
    {id: 'setup', title: 'Setup fee', price: new FixedPrice({amount_cents: 500})},
    {
      id: 'gpu-minute',
      title: 'GPU compute',
      price: new VariablePrice({billing_terms: '$0.20 per GPU minute, billed as used', quote_cents: 2000}),
    },
    {
      id: 'plan',
      title: 'Monthly plan',
      price: new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY', quote_cents: 10_800}),
    },
  ],
});
if (!payment.paid) return payment.response;

await payment.emitCharge({lineItemId: 'gpu-minute', amountCents: 600, idempotencyKey: 'job-1:t1'});
await payment.emitCharge({lineItemId: 'plan', idempotencyKey: 'plan-1'});
return payment.withReceipt({orderId: 'ord_1', proofHash: computeProofHash(jobLog)});
```

- `emitCharge` signs one charge receipt: the checkout, the payment mandate id,
  an optional `lineItemId` on the frozen cart (omitted on budget-only checkouts),
  the amount (or `usage` for rated variable lines), and the idempotency key. It answers
  the receipt as `receipt`, with its `id` and `jws`; a repeat of the key answers
  the receipt of the first charge. On `payment` it takes no `checkoutId`. It is
  one stateless call, so several replicas of your server can charge one checkout.
  Leave the promise unawaited to bill without a wait, and await each charge
  before you close: a charge after the close is refused with
  `ap2_checkout_closed`. Lane orders the charges by arrival; pass `follows`,
  the `idempotencyKey` of the charge before this one, to set the order across
  replicas. A charge over the budget answers
  `status: 'reauthorization_required'` with the processor's
  `approvalUrl` and the key; retry with the same key after the buyer approves.
- `buyer.emitCharges([...])` (or `lane.asMerchant().emitCharges`) bills several
  lines, of one checkout or of several, in one awaited call and answers one
  `EmitChargeResult` per item, in order. Each item takes the options of
  `emitCharge` with a required `idempotencyKey`. The batch is not atomic: Lane
  records each item on its own, so one item can be refused while the others
  record. A retry of the batch with the same keys is safe; Lane records each
  charge once and answers a repeat as `duplicate`. The SDK buffers nothing.
- Every status, state and outcome is a string literal union matching its wire
  string, for example `if (charge.status === 'recorded')`.
- `emitCharge` handles recurring lines automatically: when `lineItemId` (or the
  sole non-discount line on a `BillingSession` / `PaidCheckout`) is a
  `RecurringPrice`, `emitCharge` invokes `EmitSubscription` and returns
  `{status: 'recorded', kind: 'subscription', subscription, ...}` instead of
  `kind: 'charge'`. The subscription outlives `close`; call
  `cancelSubscription({checkoutId, lineItemId})` (or `payment.cancelSubscription({lineItemId?})`)
  to stop it. The session lists each subscription as `{line_item_id, status, paid_through?}`.
- `client.billingSession(target)` and `client.checkout(target)` return one
  unified `BillingSession` handle (which `PaidCheckout` extends) covering both
  pre-freeze staging (`add`, `remove`, `clear`, `items`, `status`, `start`) and
  post-freeze checkout operations (`get`, `emitCharge`, `chargeStep`,
  `updatePricing`, `close`, `withReceipt`, `cancel`, `reverse`, `updateReceipt`,
  `cancelSubscription`), with swappable `setSessionId` and `setCheckoutId`.
- `price` provides concise camelCase builders (`price.fixed(500)`,
  `price.variable('per token', {quoteCents: 1000})`,
  `price.recurring(900, 'MONTHLY')`, `price.discount(200)`) that return the
  frozen price class instances.
- `close` (or `payment.withReceipt`) takes an `orderId` and no amount,
  signs the order confirmation, and closes the session. `cancel` cancels
  a checkout that has no order, and `reverse` refunds or reverses a closed checkout.
- Lane defines signed webhooks for each change of a mandate or a subscription:
  `mandate.approved`, `mandate.declined`, `mandate.expired`,
  `mandate.cancelled`, `mandate.reauthorized`, `subscription.paused`,
  `subscription.resumed` and `subscription.cancelled`. Handle each one in
  `webhooks.on`. After `mandate.cancelled`, stop the service and bill nothing
  more on the checkout: Lane refuses a later charge. Lane can deliver an event
  more than once and out of order, so make each handler idempotent, and read
  the checkout when the order matters. Lane does not emit these eight events yet.
- The SDK sends no telemetry and exposes no telemetry or OTLP logging webhook
  handlers. Configure batched payment telemetry (`telemetry.events`) and bare
  OTLP/JSON log export (`telemetry.otlp_logs`) webhooks in the Lane Console
  under Settings -> Webhooks.
- `lane.fromContext(extra).billingSession(sessionId).add({item | lineItemId | id, price, …})`
  builds a billing session across tools and answers the `BillingSessionSnapshot` with its totals, and
  `billingSession(sessionId).status()` answers `{sessionId, status, session, checkout}` where
  `status` is `'open'` before freeze or the freezing checkout's state
  (`'awaiting_approval' | 'authorized' | 'closed' | 'cancelled'`). A line item id has one
  line: a second add merges only at the same price type, terms and unit price,
  and any other second line is refused with `ap2_cart_lines_conflict`. A
  partial `remove` that leaves part of a cent is refused the same way. Each
  write appends at the head sequence that it read, so two instances never
  both store conflicting lines. `startBillingSession({sessionId})` signs it and freezes it; a later change is
  refused with `ap2_cart_frozen`. A call with `price`, `lineItems`, or `budgetCents` freezes its
  billing session id the same way. A session takes its lines from the `BillingSession` or from the
  call, never both (`ap2_cart_lines_conflict`). The store keeps the session id on
  the checkout as `checkout.sessionId`.
- A retry with the cart id must match what the cart signed: another tool
  (`ap2_tool_revision_changed`), other arguments (`ap2_args_hash_mismatch`) or
  other lines (`ap2_cart_frozen`) are refused. A cart id whose checkout is
  closed or cancelled is refused with `ap2_checkout_closed`. None of these opens
  a second checkout for the cart id.
- A paid answer can come more than once for one approval: a retry with the same
  approval answers `paid: true` with the same `checkoutId` and payment fields
  until you close or cancel the checkout. Make delivery idempotent for each
  `checkoutId`. The `customerId` of a checkout is fixed when the checkout is
  created: the repeat carries it, and a retry that names another one, or names
  one for a checkout created with none, is refused with `ap2_cart_frozen`.
  Another approval on an authorized checkout is refused with
  `ap2_mandate_replayed`.
- An approval lives until its signed `exp`. While the checkout awaits
  approval, the library judges the `exp` and `nbf` of the open payment
  mandate, the freshness of its `kb+jwt` and the expiry of the cart at now. A
  repeat of an authorized checkout judges them at the time of the
  authorization, so it answers paid after they pass. It judges the receipt
  `exp` at now: after it, a repeat is refused with
  `ap2_payment_receipt_invalid`, and the checkout stays authorized until you
  close or cancel it. A refusal after the approval that no retry can correct
  (an authentic mandate or a cart past its `exp`, an environment conflict, a
  buyer field that the signed cart requested and the mandate omits, a wallet
  that is not the buyer bound to the `customerId`) cancels the checkout and
  releases the hold. A signature or format failure, an `nbf` in the future and
  a stale `kb+jwt` release nothing: the processor can replace the evidence,
  and an `nbf` can become valid. A stale `kb+jwt` never becomes valid; only
  the processor can replace it. A payment receipt needs an `exp`. The store
  cancels the checkout first, and only while it awaits approval, so a release
  never cancels a checkout that another call authorized; that release answers
  `store_conflict`. Lane logs a failed processor cancel, and
  the checkout stays cancelled; `cancel` on it asks the processor to
  cancel the session again.

## 4. The mandates

| Mandate | Signer | What it binds |
|---|---|---|
| `CartMandate` | merchant | the lines, their prices, `maximum_total_cents`, `cart_hash` |
| `OpenPaymentMandate` (`mandate.payment.open.1`) | buyer, in the wallet | `aud` the processor; `payment.budget`, `payment.allowed_payees` (the merchant), `payment.reference` (the `cart_hash`) |
| `PaymentReceiptMandate` | processor | the payment status and the `cart_hash` |
| `OrderConfirmationMandate`, `DeliveryAttestationMandate` | merchant | the order and the `proof_hash` of its delivery |

A charge is not a mandate, because AP2 defines no billing event. Each charge
has a `ChargeReceipt` (`typ` `lane+charge-receipt+jwt`, no `vct`), signed by
your way to sign: `signingKeys`, the `signer` hook, or Lane's signer. Lane
attaches it to the payment mandate that its `payment_mandate_id` names. It is
neither the processor's `PaymentReceiptMandate` nor the order receipt of
`updateReceipt`. `lane.asMerchant().mandateGraph(checkoutId)` answers
the receipts in `chargeReceipts`, in Lane's order; `mandates(checkoutId)` lists
mandates only. Check one with `verifyChargeReceiptJws(jws, key)`.

`startBillingSession` verifies the open payment mandate: the signature, that `aud`
is an accepted processor, that the reference is the cart hash, that the
merchant is a payee, and the environment. It never reads the budget; the
processor holds within it. Buyer fields that the cart requests
(`requiredBuyerFields`) arrive on the mandate's `buyer`, from a compact JWS or
an SD-JWT with selective disclosures.

`customerId` is your own opaque id for the user; never an email or other
personal data. The first purchase with a `customerId` binds it to the buyer of
the approving wallet. A later purchase that another buyer approves is refused
with `ap2_buyer_identity_mismatch`, and only `identities.update` moves the
binding.

## 5. Components

`createLanePayments(config)` returns a `LanePayments` root. You supply only
the parts that are yours: a way to sign (`signingKeys` or a `signer` hook),
and `resolveCaller`.

You cannot supply the store, the processor client, the accepted processors
or the issuer keys. You choose the processor with `provider` (default
`LANE_PROCESSOR`) and the wallets with `wallets` (default `[LANE_WALLET]`),
each an entry of `defineProvider`; the provider fixes the rest, and
`createLanePayments` ignores a field that its type does not name.
The processor settles every checkout with your API key.

| Part | Contract | Yours | Lane's |
|---|---|---|---|
| Signing | `signingKeys` or `SignerConfig` | `signingKeys` (you publish `exportPublicJwks(signingKeys)` at `signingJwksUri`), or a `signer` hook `{kid, alg, signingJwksUri, sign}` | omit `signer` and `signingKeys`; the processor holds the key and hosts the JWKS |

A `signer` hook is a plain object for a key that the SDK never holds, such as
a key in a KMS or an HSM. Lane prepares the payload of each mandate, and the
SDK checks it against your call; a mismatch throws `LaneManagedApiError` with
code `internal` before the hook signs. The SDK builds the JWS header
`{alg, kid, typ}` and calls `sign` with the JWS signing input, the
bytes of `BASE64URL(header).BASE64URL(payload)`. `sign` answers the raw
signature: 64 bytes `R || S` for `ES256` (not DER), 64 bytes for an Ed25519
`EdDSA` key, the PKCS #1 v1.5 signature for `RS256`. The hook cannot change
what the SDK signs or where it sends it. `createLanePayments` refuses a hook
with no `sign` function, a blank `kid`, another `alg`, or a `signingJwksUri`
that is not https; a signature of the wrong length rejects with
`Ap2CryptoError`.

```ts
const lane = createLanePayments({
  clientId: process.env.LANE_CLIENT_ID!,
  clientSecret: process.env.LANE_CLIENT_SECRET!,
  resource: new URL('https://shop.example/mcp'),
  signer: {
    kid: 'shop-sig-2026',
    alg: 'ES256',
    signingJwksUri: new URL('https://shop.example/.well-known/lane-sig-jwks.json'),
    sign: (signingInput) => kms.signRaw({keyId: 'shop-sig-2026', message: signingInput}),
  },
});
```

A mandate of your own, a subclass of `AP2Mandate` with
`defineMandateExtension` extensions, is signed the same way:
`await lane.signMandate(warranty)` keeps the JWS on `warranty.jws` and answers
the record. The processor's signer signs only the four built-in mandate kinds,
through `MandateSigningService.SignMandate`, and refuses another kind with
`TypeError`.

The signer sets the transport. The AP2 capability reports `managed` for Lane's
signer and `self_managed` for yours.

| Signer | Transport | Signing mode |
|---|---|---|
| The processor's | Connect over HTTP to the base URL of the provider; `signMandate` calls `MandateSigningService.SignMandate` | `managed` |
| Yours | Connect over HTTP to the base URL of the provider; the processor prepares each mandate, and the SDK checks it and signs it locally | `self_managed` |

The record holds `merchant`, `lineItems`, `identities`,
`paymentMethods`, `disputes` and `webhooks` in every composition, and nothing else. Keep
your own reference to a `signer` hook that you pass. An operation refuses
a record that `createLanePayments` did not return.

`createLanePayments` refuses blank or half-specified `clientId`/`clientSecret`,
malformed `headers`, `signingKeys` together with `signer`, `signingJwksUri`
without `signingKeys`, also when `merchant` carries it, and a `provider` whose
role, protocol, API version, version header or base URL it cannot use, with a
`TypeError` that names the
field. A conflicting top-level `resource`, `merchantId`, or `signingJwksUri`
throws `RangeError`; set each field once.

The SDK calls only the `mcp_payments.processor.v1` services of the processor.
The processor calls its wallet and its settlement backend; the SDK never does.

`lane.lineItems` (type `LaneLineItems`) and `lane.identities` (type
`LaneIdentities`) are the line item catalog and the buyer identities of Lane's store in
every composition. You receive them; you never construct, extend or implement
them. Line item definitions carry no price; each billing session line carries it.

## 6. Errors

An operation answers a business refusal as it always did: an AP2 code is a
result with `errorCode` (or the error that the operation documents), an
`invalid_request` throws `TypeError` and a `not_found` throws `Error`, each
with `code`. Any other failure of a Lane call throws one error type,
`LaneManagedApiError`, never a `ConnectError`. Its `code` is stable:

| Connect code | `code` | `status` |
|---|---|---|
| `Unauthenticated` (missing or unknown API key) | `unauthorized` | 401 |
| `Unavailable`, or no answer (`cause` holds the network error) | `unavailable` | 503 |
| `DeadlineExceeded` (an attempt ran out of time) | `deadline_exceeded` | 504 |
| `ResourceExhausted` | `resource_exhausted` | 429 |
| `Internal`, or an answer that is not the Connect protocol | `internal` | 500 |
| `Unimplemented` | `unimplemented` | 501 |
| any other code | its name in snake case | its HTTP status |

The message is `<code>: <message of Lane>`. A refusal that `lane.lineItems`,
`lane.identities` or the processor client throws is a `LaneManagedApiError` with
the refusal code, a `body` of `{code, message}` and the HTTP status of that
code, such as 404 for `not_found`.

With your signer, a `SigningRequired` answer that is malformed, or that
prepares a mandate whose claims do not match your call, throws
`LaneManagedApiError` with the code `internal` and the status 502. The
message names the field and no claim value. Your hook signs nothing.

A refusal of `SignMandate` throws `LaneManagedApiError` with the refusal code,
like any other rpc; an answer with an empty `jws` throws it with the code
`internal`.

## 7. Wire contract

The protobuf contract in `@getonlane/mcp-payments-proto` (`buf.build/lane/mcp-payments`)
defines the wire between a merchant and a payment processor, in four packages:

| Package | Holds |
|---|---|
| `mcp_payments.processor.v1` | 13 focused microservices grouped into three domain `.proto` files (54 unary RPCs total): `merchant.proto` defines 8 merchant-facing services (`CartService`, `LineItemService`, `CheckoutService`, `BillingService`, `IdentityService`, `PaymentMethodService`, `DisputeService`, `MandateSigningService` — 35 RPCs called by `@getonlane/mcp-payments`); `payment_processor.proto` defines 4 mandate-only processor services (`ProcessorSessionService`, `ProcessorBillingService`, `BuyerVaultService`, `ProcessorDisputeService` — 16 RPCs with zero line item, cart, or CRM state and an isolated PCI vault boundary); and `wallet.proto` defines `WalletService` (3 RPCs for buyer checkout approval and mandate acceptance) |
| `mcp_payments.common.v1` | the messages that more than one package shares: the refusal, the caller and the actor, the cart line and its prices, the saved card, the mandate envelopes of client signing, and the buyer fields |
| `mcp_payments.webhook.v1` | `WebhookEvent`, the body of each webhook event |
| `mcp_payments.registry.v1` | `Provider` and `ProviderRegistry`, the config of a provider (section 8) |

Lane is one processor that serves this interface. A refusal is an answer: each response has `oneof outcome`
with a `Refusal refusal` member. `@getonlane/mcp-payments-proto` ships `proto/`, `buf.yaml`
(BSR module `buf.build/lane/mcp-payments`), `buf.gen.yaml`, and generated Protobuf-ES v2 serialization schemas and
Connect service descriptors (`@bufbuild/protobuf`), with zero SDK classes or business logic. Neither
the merchant SDK nor any processor server shares domain types across the proto boundary: each side
serializes and deserializes generated protobuf messages directly.

Over HTTP, the SDK posts each call in the binary protobuf format to
`<base URL>/mcp_payments.processor.v1.<Service>/<Method>` of the provider
(`https://pay.getonlane.com` for `LANE_PROCESSOR`), sending
`authorization: Basic <base64(clientId:clientSecret)>` when `clientId` and
`clientSecret` are passed (or resolved from `LANE_CLIENT_ID` and
`LANE_CLIENT_SECRET`), any entries returned by `headers` (which can add custom
headers or override `authorization` for third-party processors), the SDK
`user-agent`, and the API version in the header of the provider
(`mcp-payments-version: 2026-12-08`). Each attempt
waits at most 30 seconds by default (`attemptTimeoutMs`). The SDK retries a call
only when a repeat cannot do harm: a read (`NO_SIDE_EFFECTS` in the proto), an
`IDEMPOTENT` rpc (`ArchiveLineItem`, `DetachPaymentMethod`, `EmitCharges`), or a
request with a non-blank idempotency key. It retries a network failure, a
timeout, `unavailable`, `resource_exhausted` and `unknown`, at most five times
with jittered exponential backoff. A server that answers the SDK mounts the
services at those paths with the Connect protocol and the binary format, and
reads the headers it requires.

### Inspecting service definitions & code generation

Import `@getonlane/mcp-payments/services` to inspect every generated Connect service descriptor,
its typed `*ServiceHandlers`, its exact `.proto` source file and RPC method catalog
(`SERVICE_DEFINITIONS`), and the `buf generate` codegen recipe (`SERVICE_CODEGEN`):

```ts
import {
  MERCHANT_SERVICES,
  PAYMENT_PROCESSOR_SERVICES,
  SERVICE_CODEGEN,
  SERVICE_DEFINITIONS,
  WALLET_SERVICES,
} from '@getonlane/mcp-payments/services';

console.log(SERVICE_CODEGEN);
// { packageName: '@getonlane/mcp-payments-proto', command: 'buf generate',
//   bufConfig: 'buf.yaml', genConfig: 'buf.gen.yaml', plugin: '@bufbuild/protoc-gen-es', ... }

for (const svc of SERVICE_DEFINITIONS) {
  console.log(`${svc.name} (${svc.domain}) <- ${svc.protoFile}`);
  for (const rpc of svc.methods) {
    console.log(`  ${rpc.path} [${rpc.idempotency}] ${rpc.inputType} -> ${rpc.outputType}`);
  }
}
```

Four scripts in `@getonlane/mcp-payments-proto` maintain and verify code generation from `proto/`
using `buf.yaml` and `buf.gen.yaml` (`@bufbuild/protoc-gen-es`):

```sh
pnpm proto:lint      # buf lint (STANDARD)
pnpm proto:generate  # buf generate into src/gen
pnpm proto:check     # fails when src/gen differs from a fresh buf generate
pnpm proto:breaking  # buf breaking (FILE) against proto/ on origin/main
```

## 8. Supported interfaces

See the **[Wallet & Payment Processor Registry (`PROVIDERS.md`)](./PROVIDERS.md)** for the complete list of built-in, reference, and community-listed payment processors and buyer wallets, their endpoints, JWKS URLs, auth schemes, and the pull request checklist for adding a new provider.

A provider needs no row in [`PROVIDERS.md`](./PROVIDERS.md) and no release of this package. A
merchant passes the entry of any processor, and of any wallet, at run time.
An entry is a `Provider` of `mcp_payments.registry.v1` in protobuf JSON, which
the provider publishes. `defineProvider` reads it, refuses an unknown field or
an entry that the SDK cannot use, and answers the frozen entry. The SDK fetches
nothing: you fetch or import the document.

```ts
import {createLanePayments, defineProvider} from '@getonlane/mcp-payments';
import acmePay from './acme-pay.provider.json' with {type: 'json'};
import acmeWallet from './acme-wallet.provider.json' with {type: 'json'};

export const lane = createLanePayments({
  provider: defineProvider(acmePay),
  wallets: [defineProvider(acmeWallet)],
  headers: {authorization: `Bearer ${process.env.ACME_PAY_API_KEY!}`},
  resource: new URL('https://shop.example/mcp'),
});
```

The client calls only the `baseUrl` of `provider`, with its version header,
and `lane.capability()` names its issuer. `startBillingSession` refuses, with
`RangeError` (`code: 'invalid_request'`), a handoff whose wallet option names the approval tool of no
entry of `wallets`. An entry needs a lower-case `id`, `keys` (a non-blank
issuer and an https `jwksUrl`), and https URLs (http only on localhost, no
credentials). A processor needs the protocol `PROTOCOL_CONNECT`, an
`apiVersion` of `"2026-12-08"`, a version header, a `baseUrl` and only
services of `mcp_payments.processor.v1`; a wallet needs
`wallet.approvalMcpTool`.

For local sandbox testing against a processor running on `http://127.0.0.1`, construct a provider entry with `defineProvider`:

```ts
import {createLanePayments, defineProvider, LANE_WALLET} from '@getonlane/mcp-payments';

const localProcessor = defineProvider({
  id: 'local-sandbox',
  displayName: 'Local Sandbox Processor',
  role: 'ROLE_PROCESSOR',
  baseUrl: 'http://127.0.0.1:13007',
  protocol: 'PROTOCOL_CONNECT',
  authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
  apiVersion: '2026-12-08',
  apiVersionHeader: 'mcp-payments-version',
  keys: {
    issuer: 'http://127.0.0.1:13006/.well-known/lane-processor.json',
    jwksUrl: 'http://127.0.0.1:13006/.well-known/jwks.json',
  },
  processor: {
    services: [
      'mcp_payments.processor.v1.CartService',
      'mcp_payments.processor.v1.LineItemService',
      'mcp_payments.processor.v1.CheckoutService',
      'mcp_payments.processor.v1.BillingService',
      'mcp_payments.processor.v1.IdentityService',
      'mcp_payments.processor.v1.PaymentMethodService',
      'mcp_payments.processor.v1.DisputeService',
      'mcp_payments.processor.v1.MandateSigningService',
    ],
  },
});

export const lane = createLanePayments({
  provider: localProcessor,
  wallets: [LANE_WALLET],
  clientId: process.env.LANE_CLIENT_ID!,
  clientSecret: process.env.LANE_CLIENT_SECRET!,
  resource: new URL('https://shop.example/mcp'),
});
```

See [`PROVIDERS.md`](./PROVIDERS.md) for the full wallet and payment processor
registry (including `LANE_PROCESSOR`, `LANE_WALLET` from `src/providers.json`,
example processors, and reference test entries).

To build a custom payment processor (with zero catalog, cart, or CRM state):

1. Write your `Provider` entry JSON (see `examples/custom-processor/provider.json`),
   or add a built-in row to `src/providers.json`. Set `role`, a stable
   lower-case `id`, `displayName`, `baseUrl`, `protocol`
   (`PROTOCOL_CONNECT`), `authScheme`, `apiVersion` (`"2026-12-08"`),
   `apiVersionHeader`, and `keys`. List the services you serve in
   `processor.services`: typically the four mandate-only processor services
   (`ProcessorSessionService`, `ProcessorBillingService`, `BuyerVaultService`,
   `ProcessorDisputeService`) and `WalletService` (plus any `MERCHANT_SERVICES`
   if you also host a merchant catalog/cart ledger).
2. Implement the services. TypeScript servers depend only on
   `@getonlane/mcp-payments-proto` (`@bufbuild/protobuf` schemas, enums, and
   Connect service descriptors) plus `@connectrpc/connect` (`ServiceImpl<typeof Service>`)
   and `jose` — with zero dependency on `@getonlane/mcp-payments` and zero
   `buf generate` setup. See `examples/custom-processor/src/server.ts` for a
   standalone starter, or `templates/multi-service-processor/` for serving
   multiple proto services on one machine either through single-port Connect
   router multiplexing or as separate local processes behind a standard reverse
   proxy (`Caddyfile` or `nginx.conf`). Go, Python, Rust, and Java servers
   generate stubs from `@getonlane/mcp-payments-proto`'s `proto/` directory or
   BSR module `buf.build/lane/mcp-payments`. Register handlers on a Connect
   router at your `baseUrl`, require the version header, return business
   refusals in `outcome.refusal`, and throw `Code.Unauthenticated` for invalid
   credentials.
3. Validate your server with the conformance CLI (full `provider.json`, one domain, or individual services):
   ```sh
   # Full provider.json validation
   npx mcp-payments-conformance \
     --provider ./examples/custom-processor/provider.json \
     --api-key "$PROCESSOR_API_KEY"

   # Verify a single microservice directly by URL (no provider.json required)
   npx mcp-payments-conformance \
     --url http://127.0.0.1:3010 \
     --service BuyerVaultService \
     --api-key "$PROCESSOR_API_KEY"

   # Verify one domain (merchant | payment_processor | wallet), run SDK smoke checks, or inspect checks and generated JSON fixtures
   npx mcp-payments-conformance --provider ./provider.json --domain payment_processor --api-key "$PROCESSOR_API_KEY"
   npx mcp-payments-conformance --smoke
   npx mcp-payments-conformance --list
   npx mcp-payments-conformance --fixtures --service BuyerVaultService
   ```
   For live servers that verify merchant or wallet JWS signatures against pinned public keys, pass `--signing-key-jwk <path-or-json>` and `--wallet-key-jwk <path-or-json>`. Every declared check passes; undeclared services report `unsupported`.

   Conformance checks and per-service RPC liveness scenarios are generated directly from the protobuf service definitions in `@getonlane/mcp-payments-proto`, and all 20 chained multi-step scenarios (inputs, `{{steps.<id>.*}}` bindings, and expected protobuf JSON outputs) live in one single fixture file shipped at `@getonlane/mcp-payments/conformance/fixtures.json` (`CONFORMANCE_FIXTURES`). Call `generateConformanceFixtures()` (or pass `--fixtures`) to export the complete generated JSON fixture suite for other languages, or pass `fixtures` (`--fixtures-file`) to run custom JSON scenarios:
   ```ts
   import {
     CONFORMANCE_FIXTURES,
     generateConformanceFixtures,
     runServiceConformance,
     runSmokeChecks,
   } from '@getonlane/mcp-payments/conformance';

   const smoke = await runSmokeChecks();
   if (!smoke.ok) throw new Error(JSON.stringify(smoke.checks, null, 2));

   const vaultFixtures = generateConformanceFixtures({services: ['BuyerVaultService']});
   const report = await runServiceConformance({
     baseUrl: 'http://127.0.0.1:3010',
     services: ['BuyerVaultService'],
     clientId: process.env.LANE_CLIENT_ID!,
     clientSecret: process.env.LANE_CLIENT_SECRET!,
   });
   if (!report.ok) throw new Error(JSON.stringify(report.checks, null, 2));
   ```
4. To list your wallet or payment processor in the registry, open a pull request
   adding your row to [`PROVIDERS.md`](./PROVIDERS.md) (and, for a built-in SDK
   entry, to `packages/mcp-payments/src/providers.json`), with the conformance
   report.

## Package exports

| Package | Purpose |
|---|---|
| `@getonlane/mcp-payments` | Merchant SDK surface (`.`): `createLanePayments`, price classes (`FixedPrice`, `VariablePrice`, `RecurringPrice`, `DiscountPrice`), `DiscountLineItem`, `defineLineItem`, `computeProofHash`, `extractBuyerId`, `generateLaneKeyPair`, `exportPublicJwks`, `verifyWebhook`, `createWebhookHandler`, `AP2Mandate`, `defineMandateExtension`, `verifyChargeReceiptJws`, error classes (`PaymentNotAdmitted`, `LaneManagedApiError`, `Ap2CryptoError`), built-in providers (`LANE_PROCESSOR`, `LANE_WALLET`, `defineProvider`), and portable caller/header/result types |
| `@getonlane/mcp-payments/conformance` | Service-definition-generated conformance suite and JSON fixture harness (`CONFORMANCE_FIXTURES`, `generateConformanceFixtures`, `runConformance`, `runServiceConformance`, `runSmokeChecks`, `listConformanceChecks`, `CONFORMANCE_SERVICES`, `CONFORMANCE_DOMAINS`) plus the single declarative fixture file at `@getonlane/mcp-payments/conformance/fixtures.json` |
| `@getonlane/mcp-payments-proto` | Pure protobuf wire contract: `.proto` definitions (`merchant.proto`, `payment_processor.proto`, `wallet.proto`, `common.proto`, `registry.proto`, `webhook.proto`), `buf.yaml`, `buf.gen.yaml`, and generated Protobuf-ES v2 serialization schemas and Connect service descriptors |

`AGENTS.md` describes the source layout.
