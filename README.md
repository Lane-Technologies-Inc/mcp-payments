# `@getonlane/mcp-payments`

AP2 payments for any MCP server. The merchant signs a cart, the buyer signs an
open payment mandate in a wallet, the processor holds and bills within it, and
the merchant emits billing events and closes the checkout.

```bash
npm install @getonlane/mcp-payments
```

## Configure

```ts
import {computeProofHash, createLanePayments, price} from '@getonlane/mcp-payments';

const lane = createLanePayments({
  resource: new URL('https://reports.example.com/mcp'),
  resolveCaller: (extra) => callerFromVerifiedToken(extra),
  variableBudget: {maximumTotalCents: 2000},
});
```

- `clientId` and `clientSecret` default to `LANE_CLIENT_ID` and
  `LANE_CLIENT_SECRET`. The processor reads sandbox or live from the secret.
- `resolveCaller` returns `{sub, clientResource?}` from the verified claims of
  the request token, never the token itself. Each `sub` owns its own quotes and
  checkouts. Without a caller, every operation refuses with
  `caller_unauthenticated`.
- `resource` is optional for a sandbox credential. Lane signs by default; pass
  `signingKeys` or a `signer` hook to sign in your own process.

## Choose a billing shape

| Shape | Use it when | The buyer approves |
| --- | --- | --- |
| Fixed `lane.paidTool` | each call has a known price | each call |
| Metered or variable `lane.paidTool` | calls draw on a budget | one budget per caller |
| `lane.tool` with a quote | a purchase spans tools, or you settle yourself | each frozen quote |

### 1. A fixed paid tool

One frozen cart per call. The first call returns `payment_required` and does
not run the handler. After the buyer approves, the retry runs the handler,
bills the line and closes the checkout with the proof hash of the output. A
handler error cancels the checkout.

```ts
const report = lane.paidTool<{ticker: string}>(
  {name: 'generate_report', price: 500},
  async (args) => buildReport(args.ticker),
);
server.registerTool('generate_report', {inputSchema: {ticker: z.string()}}, report);
```

### 2. A metered or variable paid tool

Every metered and variable paid tool of one `LanePayments` shares one budget
cart per caller (`variableBudget`, default 1000 cents; `variableBudget.name`
sets the quote id `paid@<name>`). The buyer approves it once. Each call
charges after the handler succeeds. Each charge carries a `proof_hash` and the
tool name, and Lane refuses a charge on a line of another tool with
`charge_invalid`.

```ts
const search = lane.paidTool(
  {
    name: 'search',
    price: price.metered('$0.02 per query', {unit: 'query', unitPriceCents: 2}),
    unitsPerCall: 1,
    callFee: price.metered('$0.01 per call', {unit: 'call', unitPriceCents: 1}),
  },
  async (args: {q: string}) => runSearch(args.q),
);

const summarize = lane.paidTool(
  {name: 'summarize', price: price.variable('Up to $0.50 per summary', {maxCentsPerCharge: 50})},
  async (args: {url: string}, call) => {
    const summary = await summarizePage(args.url);
    call.charge({cents: summary.costCents});
    call.evidence(computeProofHash({summaryId: summary.id}));
    return summary.text;
  },
);
```

- A metered tool declares `unitsPerCall` (no report) or `maxUnitsPerCall` (the
  handler calls `call.charge({units})`). A variable tool takes its per-call
  maximum from `maxCentsPerCharge`.
- A call that the remaining budget cannot cover returns
  `reauthorization_required` before the handler runs. A top-up is a
  replacement mandate on the same checkout, which Lane verifies on the next
  call. When the wallet declines the top-up, the call closes the checkout and
  returns the handoff of a new cart.
- The checkout closes when the budget cannot pay for the cheapest call, on
  `lane.release(caller)`, on a wallet revoke, on a declined top-up, or at
  expiry. The next call freezes a new cart that needs a new approval.
- Calls of one caller run one after the other in one process. The charge key
  holds the call id of `resolveCallId` (default: the MCP `sessionId` and
  `requestId`). Without a session id, as on a stateless transport, each call
  bills under a random key, so return an id that the client repeats on a
  retry.

### 3. A quote across tools

`lane.tool` runs its handler at once. The handler names a quote, adds lines,
freezes the quote, then checks it out. `checkout()` throws
`PaymentNotAdmitted` until the buyer approves; `lane.tool` returns its MCP
result.

```ts
const addFlight = async (args: {quote_id: string; price_cents: number}, extra: unknown) =>
  lane.fromContext(extra).quote(args.quote_id).add({id: 'flight', title: 'Flight', price: args.price_cents});

const checkoutTrip = lane.tool<{quote_id: string}>({name: 'checkout_trip'}, async (args, ctx) => {
  const quote = ctx.quote(args.quote_id);
  await quote.freeze({tool: 'checkout_trip', args});
  const paid = await quote.checkout();
  await paid.emitCharge({lineItemId: 'flight', idempotencyKey: `${paid.checkoutId}:flight`});
  return paid.withReceipt({content: [{type: 'text', text: 'Trip booked.'}]});
});
```

Settle with `emitCharge`, `close` (or `withReceipt`), `cancel`, `reverse`,
`updateReceipt` and `updateChargeReceipt`. A background worker uses
`lane.asMerchant()`. Outside `lane.tool`, catch `PaymentNotAdmitted` and
return `err.result`.

## Price kinds

| Kind | Builder | A charge sends | Lane bills |
| --- | --- | --- | --- |
| Fixed | `500` or `price.fixed(500)` | nothing | the amount |
| Metered | `price.metered(terms, {unit, unitPriceCents, perUnits?, estimatedUnits?})` | `usage: {quantity, unit}` | `round_half_up(quantity * unitPriceCents / perUnits)`, at least 1 cent |
| Variable | `price.variable(terms, {maxCentsPerCharge})` | `amountCents` | the amount, at most `maxCentsPerCharge` |

`price.recurring(amountCents, frequency)` and `price.discount(cents)` build
subscription and discount lines for a quote. Every amount is integer cents of
USD.

A line of a product that you created in the Lane console can name a stored
price in place of `price`: give the product id in `lineItemId` and the price id
in `priceId`, for example
`quote.add({lineItemId: 'prod_01JD8Q4R6S0T2V4X6Z8B0D2F4H', priceId: 'price_01JD8Q4R6S0T2V4X6Z8B0D2F4J', quantity: 2})`.
Give exactly one of `price` and `priceId`. Lane bills the unit amount for each
unit of `quantity`, refuses an unknown or inactive price with
`line_item_unavailable`, records it on the signed line as
`extensions.lane_price`, and checks it again when the checkout opens. A console
product with an active price takes no inline `price`. `lane.lineItems.sync`
never changes a console product and names its id in `refusedLineItemIds`. With
`self_managed` signing the SDK throws `TypeError` for a `priceId` line.

## The wallet handoff

A `payment_required` result lists `wallets[]`. Each wallet option has a
`checkout_url` and either an approval MCP `tool` or an `approval_url`. The agent
passes the `checkout_url` to the wallet. The wallet calls
`mcp_payments.wallet.v1.CheckoutService` (`GetCheckout`, `SubmitApproval`,
`Decline`, `Revoke`) at that URL, and the processor pushes only
`checkout.reauthorization_requested` to the wallet. Card saving and approval
without a screen are wallet policy, not merchant options. The hosted wallet
needs the buyer on its page for each new checkout, and approves with no screen
only a top-up inside a limit that the buyer set.

## Webhooks

```ts
const lane = createLanePayments({
  resolveCaller: (extra) => callerFromVerifiedToken(extra),
  webhooks: {secret: process.env.LANE_WEBHOOK_SECRET, on: {'mandate.revoked': stopService}},
});
const {status} = await lane.webhooks.handle({rawBody: await req.text(), headers: req.headers});
```

Lane signs each delivery by [Standard Webhooks](https://www.standardwebhooks.com)
1.0.0. The SDK handles the purchase events in `WEBHOOK_EVENT_TYPES` (mandate,
subscription, settlement, hold and dispute). Make each handler idempotent on
`delivery.id`. Configure telemetry and OTLP log webhooks in the Lane Console.

## Errors

An operation that the buyer has not approved, or that Lane refuses, throws
`PaymentNotAdmitted` with the MCP result to return. Any other failed call
throws `LanePaymentsError`, whose `code` is a refusal code, a request error
code or an RPC status in snake case.

## Subpaths

| Import | Holds |
| --- | --- |
| `@getonlane/mcp-payments` | `createLanePayments`, `price`, `defineLineItem`, `computeProofHash`, errors, webhooks |
| `@getonlane/mcp-payments/ap2` | `AP2Mandate`, `defineMandateExtension`, `verifyChargeReceiptJws`, mandate types |
| `@getonlane/mcp-payments/signing` | `generateLaneKeyPair`, `exportPublicJwks`, `SignerConfig` |
| `@getonlane/mcp-payments/providers` | `defineProvider`, `LANE_PROCESSOR`, `LANE_WALLET` |
| `@getonlane/mcp-payments/providers/conformance` | `runConformance`, `runWalletConformance`, the CLI checks |

The wire contract is `@getonlane/mcp-payments-proto`
(`buf.build/lane/mcp-payments`): `mcp_payments.merchant.v1`,
`mcp_payments.processor.v1` and `mcp_payments.wallet.v1`.

## More

- Full docs: [docs.getonlane.com/sell/guides/paid-tool](https://docs.getonlane.com/sell/guides/paid-tool) and the [Payments Library reference](https://docs.getonlane.com/api-reference/mcp-payments/overview)
- [`examples/`](./examples/) and [`templates/`](./templates/): runnable servers and starters
- [`PROVIDERS.md`](./PROVIDERS.md): processors, wallets and conformance
- [`AGENTS.md`](./AGENTS.md): instructions for a coding agent
