# Integrating `@getonlane/mcp-payments`

Instructions for a coding agent that wires `@getonlane/mcp-payments` into an MCP server.

## What this library does

- `createLanePayments(config)` returns a `LanePayments` root: the members
  `merchant`, `lineItems`, `identities`, `paymentMethods`,
  `disputes` and `webhooks`, the methods that bind a client to one actor, and
  `signMandate`.
  `lane.as(caller)` and `lane.fromContext(ctx)` answer a `CallerClient`;
  `lane.asMerchant()` answers a `MerchantClient`, which has no
  `startBillingSession` and no `billingSession`. Every operation is a method of a client. A
  `{...lane}` or `{...client}` copy runs no operation and throws `TypeError`.
- The record calls Lane's `mcp_payments.processor.v1` services over Connect and HTTP
  with every signer; only `signMandate` calls Lane's managed signer. With
  `signer` or `signingKeys`, Lane prepares each mandate in a
  `SigningRequired` answer. The SDK checks the claims against the call,
  signs them in the merchant process and calls again with the JWS. Each
  operation makes one call, or two with a merchant signer; `emitCharges`
  bills a batch in one call, or two.
- `apiKey` is optional in every config (pass `apiKey` for Bearer auth and/or
  `headers` for custom request headers). `provider` names the processor
  (default `LANE_PROCESSOR`) and `wallets` the wallets whose approval tool a
  handoff may name (default `[LANE_WALLET]`). Read a provider's own entry
  with `defineProvider(json)`; no release
  of the SDK is needed for a new provider. The processor fixes the store, the
  issuer keys and its host. The config has no field for a store, a processor
  client, an accepted processor, an issuer key or a base URL. The processor
  reads sandbox or live from the key.
- Choose one part, the way to sign. Omit `signer` and `signingKeys` for Lane's
  signer, or pass `signingKeys` (publish `await exportPublicJwks(signingKeys)`
  at `signingJwksUri`), or pass a `signer` hook, a plain `SignerConfig`
  object `{kid, alg, signingJwksUri, sign}`. Lane's store is the only store.
- The `signer` hook signs bytes and nothing else: Lane prepares the payload,
  the SDK checks it against the call and builds the JWS header, calls
  `sign(signingInput)` and needs the raw signature
  back (`R || S`, 64 bytes, for `ES256`). Use it for a KMS or an HSM key. Sign a
  mandate of your own (`AP2Mandate` subclass, `defineMandateExtension`) with
  `await lane.signMandate(mandate)`; no public parameter takes a signer.
- `lane.lineItems` and `lane.identities` are typed `LaneLineItems` and
  `LaneIdentities`; a merchant never constructs, extends or implements them.
- Webhooks follow Standard Webhooks 1.0.0: the `webhook-id`,
  `webhook-timestamp` and `webhook-signature` headers, a `v1,` base64
  HMAC-SHA256 of `id.timestamp.body` keyed with the decoded `whsec_` secret,
  300 seconds of tolerance, and the `{type, timestamp, data}` body envelope.
  Register event callbacks in `webhooks.on`, with `lane.webhooks.on(event, cb)`
  / `.on('*', cb)` / `.off(...)`, or per delivery in `lane.webhooks.handle(req, callbacks)`
  (or standalone via `createWebhookHandler`); a handler gets `delivery.id`
  (`webhook-id`) as its idempotency key.
- The SDK sends no telemetry. Lane sends the payment events of the merchant's
  calls as the `telemetry.events` webhook, and as a bare OTLP/JSON logs export
  to a separate telemetry export endpoint with its own secret
  (`lane.webhooks.handleOtlpLogs`).
- `lane.paidTool(definition, handler)` is the simple abstraction for fixed-price
  paid tools (`price` in integer cents or `FixedPrice`). It registers the
  contract hash, authorizes via `startBillingSession` before running `handler`,
  normalizes plain string/JSON returns into `McpToolResult`, bills the fixed
  line on success, closes with delivery proof, and cancels on error.
- `lane.tool(definition, handler)` is the flexible tool wrapper for multi-tool
  billing sessions, variable/metered pricing, recurring subscriptions,
  budget-only envelopes, discounts, and custom settlement. Handlers manage one
  unified `BillingSession` (`ctx.session`, swappable via `ctx.setSessionId` /
  `ctx.setCheckoutId`), stage line items (`ctx.emitLineItem`), check status
  (`ctx.sessionStatus`), open/resume payment on demand
  (`ctx.startBillingSession({ ..., autoClose? })`), run metered loops with
  deterministic idempotency keys (`ctx.chargeStep`), bill (`ctx.emitCharge`,
  `ctx.billFixedLines`), reprice (`ctx.updatePricing`), and settle (`ctx.close`,
  `ctx.cancel`, `ctx.reverse`). Plain string and JSON returns are wrapped into
  `McpToolResult`, and `PaymentNotAdmitted` is caught and returned as its MCP
  result. Explicit `billingSession` selectors and `config.resolveBillingSession`
  fail closed.
- `client.emitCharge({sessionId, …})` charges the billing session of the caller
  in place of a checkout: a session that no buyer approved answers
  `payment_required` with the handoff of `startBillingSession`, and records once
  the buyer approves. It binds the tool and the argument hash only when it names
  `tool` and `args`. `emitCharges` opens no checkout.
- Each recorded charge and reauthorization carries `authorization`, the
  `AuthorizationSummary` of the window: the budget, the recorded total, the
  remainder, the capture and the hold. Admission is synchronous; card capture
  is asynchronous, and `capturedCents` is the state at the time of the answer.
- `client.startBillingSession({tool, args, sessionId, …})` is the optional
  paid-tool guard, for a tool that must not start unpaid or that binds the
  approval to its exact arguments. The first call signs the `CartMandate`, opens
  the processor session and answers `payment_required`. After the buyer
  approves, the same call verifies the user-signed `OpenPaymentMandate` and the
  processor's receipt and answers a `PaidCheckout` with `paid: true` and the
  `Checkout`. A retry with the same approval answers the same paid answer again
  until the merchant closes or cancels the checkout, so the tool delivers once
  for each `checkoutId`.
- `customerId` is the merchant's own opaque id for the user, never an email or
  other personal data. The first purchase binds it to the buyer of the
  approving wallet; a purchase that another buyer approves is refused with
  `ap2_buyer_identity_mismatch`. Only `identities.update` moves the binding.
- Every cart line has one `price`: `new FixedPrice({...})`,
  `new VariablePrice({...})` or `new RecurringPrice({...})`. The constructor
  throws `RangeError` for an invalid price, and a plain object does not
  typecheck. A `variable` line needs `billing_terms`, plain text of 1 to 280 characters
  that the wallet shows the buyer. A `variable` or `recurring` line takes an
  optional `quote_cents`, the estimate of what it will bill. Lane signs
  `maximum_total_cents`, the budget the buyer approves: the fixed amounts, the
  quotes, 0 for a `variable` line without a quote and one period for a
  `recurring` line without a quote. No line caps a charge; the processor holds
  the budget.
- Lane prices every cart in USD. No option sets a currency; the handoff, the
  signed cart and the checkout carry `currency: 'USD'`, and Lane
  refuses another currency with `invalid_request`.
- After the paid call, every client (`CallerClient`, `MerchantClient`,
  `BillingSession`, `PaidCheckout`, `ToolCall`) uses one aligned set of checkout
  methods: `emitCharge` (one charge on one line, or an auto-derived
  `EmitSubscription` start on a recurring line; await it before closing and pass
  `follows` to order charges across replicas), `updatePricing`, `close`,
  `cancel`, `reverse`, `updateReceipt`, and `cancelSubscription`.
  `client.billingSession(target)` and `client.checkout(target)` return the
  unified `BillingSession` handle (which `PaidCheckout` extends) with
  `setSessionId` and `setCheckoutId` to swap targets in place, plus `start` and
  `chargeStep`. Use `price.fixed`, `price.variable`, `price.recurring`, and
  `price.discount` as camelCase builders for the frozen price classes.
- The processor owns the hold, the budget, reauthorization and the subscription
  schedule. The SDK reads the processor's checkout session; a merchant reads
  the `Checkout` and the result of each operation.
- Every URL option, field and answer is a WHATWG `URL`; a string throws
  `TypeError` that names the field. Compare two URLs by `href`, or by `origin`
  for an origin. JSON, JWS claims and stored records hold the `href` text.
- Status, state, and outcome fields are typed as string literal unions matching
  the wire strings (for example `'recorded'`, `'authorized'`, `'active'`). Compare
  directly against string literals (`if (charge.status === 'recorded')`).

## Rules

- Authenticate the caller in your own middleware. Bind it with
  `lane.as(caller)`, or with `lane.fromContext(ctx)` and a `resolveCaller` in
  the config. A client resolves its caller once, on its first operation.
  Without a caller every operation fails closed with
  `ap2_caller_unauthenticated`. The subject (`sub`) owns the carts and the
  checkouts: a checkout of another `sub` answers `ap2_owner_mismatch`, and two
  agent clients with one `sub` share them. A background worker uses
  `lane.asMerchant()`.
- Build `{sub, clientResource}` from the verified claims of the request token,
  never from the token itself. `clientResource` is the optional canonical HTTPS
  resource URL of the calling AI agent; it is not a secret, and the library
  sends it to Lane.
- Declare `resource: new URL(...)` (or `merchant: {resource, resources}`) in
  `createLanePayments`. The SDK never derives the resource from a request header.
- Pass `sessionId` on every call. Set it from your own session model, and pass the
  same id on the first call and on the paid retry. The billing session id and the
  caller select the checkout; nothing else does. A changed purchase needs a new
  `sessionId`.
- Take the lines from `price` (one line), `lineItems` (several lines) or the
  `client.billingSession(sessionId)` billing session, never from both a call and
  a billing session (`ap2_cart_lines_conflict`).
- Read the totals from the `BillingSessionSnapshot` that `add`, `remove`,
  `clear` and `items` answer (`predictedBudgetCents`, `dueNowCents`). A second
  `add` of a line item at another price type or unit price, and a partial
  `remove` that leaves part of a cent, are refused with `ap2_cart_lines_conflict`:
  remove the line and add it again.
- A retry must match the signed cart: another tool answers
  `ap2_tool_revision_changed`, other arguments `ap2_args_hash_mismatch`, other
  lines `ap2_cart_frozen`. A closed or cancelled session answers
  `ap2_checkout_closed`. The store keeps the session id as `checkout.sessionId`.
- Return `payment.response` when `!payment.paid`. Fulfil every line of
  `payment.checkout.cart.line_items` after that.
- On `reauthorization_required`, return the response; the agent shows the
  approval URL. Retry the charge with the same `idempotencyKey`.
- `emitCharge` automatically routes a `recurring` line to `EmitSubscription`
  (in one RPC on `BillingSession` / `PaidCheckout` / `lane.tool`, or derived on
  cold clients). Start it before `close`; it keeps billing after the close until
  `cancelSubscription` or `cancel`. A period past the budget pauses it until the
  buyer approves a new budget.
- Register your tool contracts with `lane.registerTools(tools)`.

## What this library does not do

- It never reads, stores or sends a card number or a CVC, and it refuses raw
  card keys in `extensions`.
- It serves no HTTP route, advertises no capability by default and wraps no MCP
  server.
- It reads no MCP session id or JSON-RPC request id; the merchant sets `cartId`
  and `idempotencyKey`.
- It never calls the wallet or the settlement backend of a processor; the
  processor calls them.
- It never checks the mandate budget; the processor holds within it.
- It sends no telemetry. The merchant's own observability is the merchant's.

## Source layout

`src/` has flat, one-level feature folders, a single root entry point
(`src/index.ts`), and colocated `*.test.ts` files (shared fixtures live in
`fixtures/`). `src/layers.test.ts` enforces each rule below and names the file,
the import and the rule when one breaks.

- `src/lib/` (helpers) is a leaf: it imports only `src/lib/`,
  `src/definitions.ts` and `src/providers.json`. No file in `src/` imports `zod`.
- `src/providers.json` holds the built-in providers: a `ProviderRegistry` of
  `mcp_payments.registry.v1` in protobuf JSON. It is the one file of `src/`
  that names a Lane host; `src/lib/stage-public.test.ts` enforces it.
  `transport/providers.ts` holds `checkProvider`, the one check of every
  entry, and `defineProvider` and `defineProviderRegistry`, which read
  protobuf JSON through it; it reads the file into `LANE_PROCESSOR` and
  `LANE_WALLET` the same way. `transport/connect.ts` opens the channel of a
  processor (`channelFor`) and builds typed service clients (`processorClients`).
  Only `transport/`, `client/create-lane-payments.ts` and the root entry points
  import the built-in entries; a codec takes no provider knowledge, and the
  client checks a handoff against its own `wallets`.
- `@getonlane/mcp-payments-proto` holds the `.proto` contract and generated
  Protobuf-ES v2 bindings. Neither `@getonlane/mcp-payments` nor any server
  shares domain classes or runtime types across the proto boundary; each side
  serializes and deserializes generated protobuf messages directly.
  Only `src/lib/` and `src/transport/` import `@getonlane/mcp-payments-proto`
  at run time; other folders except `src/client/` import its types only. The
  client never imports `@getonlane/mcp-payments-proto`, and `.` never exports
  raw generated proto symbols.
- `src/lib/proto.ts` holds the shared scalar protobuf guards (`WireError`,
  `centsToProto`, `centsFromProto`, `instantToProto`, `instantFromProto`,
  `jsonObject`, `present`) and explicit proto enum codecs (`protoEnum(...)`)
  for every external string enum that the SDK exposes. Generated proto enum
  values are used directly on internal wire types such as `Provider` (`Role`,
  `Protocol`, `AuthScheme`). `src/lib/proto.test.ts` pins every enum codec
  and scalar guard. `src/definitions.ts` holds only what the proto does not
  define. Domain modules (`catalog/`, `checkout/`, `mandates/`, `signer/`,
  `webhooks/`) own explicit `toProto` and `fromProto` conversions directly
  against generated `@getonlane/mcp-payments-proto` messages without a generic
  reflection adapter. `transport/services.ts` holds the service descriptors
  and `<Service>Handlers` types, and `transport/connect.ts` holds `channelFor`,
  `processorClients`, `answerOf`, `refusedError`, and `LaneManagedApiError`.
- The shared features (`transport`, `catalog`, `mandates`, `signer`,
  `checkout`, `webhooks`) co-locate their types with their runtime modules and
  never import `src/client/`.
- `src/client/` holds flat modules for the merchant SDK facade: `merchant.ts`,
  `base.ts`, `discovery.ts`, `charges.ts`, `pricing.ts`, `subscriptions.ts`,
  `settlement.ts`, `checkout-handle.ts`, `session-cart.ts`,
  `require-payment.ts`, `clients.ts`, `paid-tool.ts`, `tool.ts`, `webhooks.ts`,
  and `create-lane-payments.ts`.
- `src/conformance/` holds the service-definition-generated conformance suite
  and SDK smoke modules: `fixtures.json` (single declarative JSON fixture file
  with all 20 chained scenarios), `fixture-suite.ts`, `fixture-runner.ts`,
  `specs.ts`, `harness.ts`, `universal.ts`, and `smoke.ts` (re-exported by
  `src/conformance.ts`).
- The SDK holds no engine and no store. Server implementations depend only on
  `@getonlane/mcp-payments-proto` and never import `@getonlane/mcp-payments`.

Modules import concrete files directly: there are no internal `index.ts`
barrels, no `src/entrypoints/` directory, and no pure type-only files that emit
empty `.js` stubs into `dist/`. Neither folders nor individual files form an
import cycle. `package.json` exports only `.` -> `src/index.ts` (minimal
merchant SDK surface), `./conformance` -> `src/conformance.ts`
(service-definition-generated conformance suite across all 13
`mcp_payments.processor.v1` services plus packaged SDK smoke checks),
`./conformance/fixtures.json` -> `dist/conformance/fixtures.json`, and
`./package.json`; there are no cross-boundary protocol or internal subpath exports.
`bin/mcp-payments-conformance.mjs` provides the executable
`mcp-payments-conformance` CLI (including `--smoke`), `.github/scripts/` holds
CI/release/mirror automation scripts, `examples/custom-processor/` provides a
standalone reference starter for the four mandate-only processor services plus
`WalletService` using only `@getonlane/mcp-payments-proto`, and
`templates/multi-service-processor/` demonstrates single-port Connect router
multiplexing and split-process hosting behind Caddy or nginx.

## Development commands

- `pnpm typecheck` checks `src/`, `fixtures/`, `bin/`, `.github/scripts/`, `examples/`, and `templates/`.
- `pnpm test` runs the Vitest suite.
- `pnpm smoke` runs `mcp-payments-conformance --smoke` against built `dist/`.
- `pnpm build:dist` builds `dist/`.
- Wire contract: `@getonlane/mcp-payments-proto` owns `proto/mcp_payments/`,
  `buf.yaml`, and `pnpm proto:{lint,generate,check,breaking}`. A change to the
  wire updates `@getonlane/mcp-payments-proto` first; client codecs
  (`catalog/prices.ts`, `catalog/products.ts`, `checkout/checkout.ts`,
  `checkout/handoff.ts`, `checkout/delivery.ts`, `mandates/receipts.ts`) follow
  when their messages change.
