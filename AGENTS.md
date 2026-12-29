# Integrating `@getonlane/mcp-payments`

Instructions for a coding agent that wires `@getonlane/mcp-payments` into an MCP server.

## What this library does

- `createLanePayments(config)` returns a `LanePayments` root. Its config is
  flat: `resource`, `resources`, `merchantId`, `signingJwksUri`, `clientId`,
  `clientSecret`, `headers`, `provider`, `supportedPaymentMethods`,
  `signingKeys` or `signer`, `resolveCaller`, `resolveCallId`,
  `variableBudget`, `fetchImpl` and `webhooks`. `clientId` and `clientSecret` default to
  `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET`. For local setup, set `resource` to the actual
  MCP URL, including the port. A sandbox credential from the setup command
  binds to that origin on first use. A live merchant still needs its registered
  HTTPS server address.
- The root holds `merchant`, `lineItems`, `identities`, `disputes` and
  `webhooks`, the wrappers `paidTool` and `tool`, `release`, `capability` and
  `signMandate`. `lane.as(caller)` and `lane.fromContext(ctx)` return a
  `CallerClient`; `lane.asMerchant()` returns a `MerchantClient`, which has no
  `quote`. A `{...lane}` copy runs no operation.
- The SDK calls the `mcp_payments.merchant.v1` services of the processor over
  Connect. With `signingKeys` or `signer`, the processor prepares each mandate
  in a `SigningRequired` response, and the SDK checks the claims and signs in
  your process. With neither, Lane signs.
- `provider` names the processor (default `LANE_PROCESSOR`).
  `supportedPaymentMethods` names the payment methods that the merchant
  accepts (default `[LANE_WALLET, HOSTED_CARD_CHECKOUT]`): Lane signs them into
  every cart as `accepted_wallets`, and the processor refuses an approval from
  any other wallet with `wallet_not_accepted`. A `lane.paidTool` definition or
  `quote.freeze` can narrow the list, never widen it. Import the entries and
  `defineProvider` from `@getonlane/mcp-payments/providers`.

## First sandbox receipt

1. In the server package, run `npx @getonlane/mcp-payments doctor`. Ask the
   owner only to disambiguate servers or supply missing prices. Save a plan
   before edits with `doctor --paid report=fixed:500 --save .lane-plan.json`,
   replacing the sample name and price with the chosen tool and cents.
2. For a new sandbox, ensure Git ignores the server's local environment file.
   Run `npx @getonlane/mcp-payments setup --organization "Project name"`.
   Show the claim link and leave setup running while the owner signs in.
   A stopped setup cannot resume. If the link was not confirmed, run it again.
   If it was, the owner views or rotates the secret in the merchant's Server
   settings in Lane Console and fills in the ignored file.
   Credentials go directly to the local file. Never print or commit them.
3. Apply the matching recipes. Preserve free tools and existing authentication.
   Without sign-in, fixed purchases can explicitly use
   `resolveCaller: (_, lane) => lane.guestCaller()`. Preserve request metadata
   (use `inputSchema: {}` for a no-argument `registerTool` call)
   and return the private `lane/guestRef` on the approval retry.
4. Run `doctor --verify .lane-plan.json` and start the server with the local
   environment loaded. Run `npx @getonlane/mcp-payments try report --args '{}'`
   with the actual tool, safe test inputs, and `--url` pointing at the local
   MCP endpoint. Run it in the background without a short timeout, because it
   waits up to 10 minutes for the approval. Show the owner the approval link and
   leave the command running. A new run starts a new checkout and loses an
   earlier approval. Report the sandbox checkout and order IDs only once the
   command returns a receipt.

## The three billing shapes

| Shape | API | Cart | The buyer approves |
| --- | --- | --- | --- |
| Fixed paid tool | `lane.paidTool({name, price: 500 \| price.fixed(500)}, handler)` | one frozen cart per call, quote id `<tool>:<args hash>` | each call |
| Metered or variable paid tool | `lane.paidTool({name, price: price.metered(...) \| price.variable(...)}, handler)` | one shared budget cart per caller, quote id `paid@<variableBudget.name>` (default `paid@shared`) | once per budget |
| Quote | `lane.tool(definition, handler)` or `lane.fromContext(ctx).quote(id)` | the lines you `add`, then `freeze()`, then `checkout()` | each frozen quote |

Choose a shape:

1. Each call has a known price: use a fixed `lane.paidTool`. The handler holds
   no payment code. The wrapper bills the fixed line before the handler, as a
   claim of the approval, and runs the handler only when that charge is new.
   It closes with the proof hash of the output. It cancels on a handler error
   or an `isError` result, which releases the hold with nothing captured. A
   repeat call on a claimed approval returns `approval_replayed` with
   `retry_after_seconds` and runs no handler. After 15 minutes the wrapper
   cancels a claimed checkout that is still open and returns a new handoff, or
   `checkout_closed` for a guest reference or a `try` retry. The handler has
   14 minutes. After them the wrapper aborts `paid.signal`, cancels the
   checkout and returns `checkout_closed`, so pass `paid.signal` to long work
   and stop when it aborts. Do not bill the fixed line in the handler.
2. Calls draw on a budget (per query, per token, per outcome, an open amount
   up to a cap): use a metered or variable `lane.paidTool`. Each call charges
   after the handler succeeds with `call.charge({units})` (metered) or
   `call.charge({cents})` (variable), and the charge carries a `proof_hash`.
   `callFee` adds a per-call line (`price.metered` in the unit `call`).
3. A purchase spans tools, has recurring or discount lines, is budget-only, or
   you settle it yourself: use `lane.tool` or a quote handle. Settle with
   `emitCharge`, `emitCharges`, `chargeStep`, `billFixedLines`,
   `updatePricing`, `close` / `withReceipt`, `cancel`, `reverse`,
   `updateReceipt`, `updateChargeReceipt` and `cancelSubscription`.

Price kinds: fixed (integer cents or `price.fixed`), metered
(`price.metered(terms, {unit, unitPriceCents, perUnits?, estimatedUnits?})`, a
charge sends `usage`) and variable
(`price.variable(terms, {maxCentsPerCharge})`, a charge sends `amountCents` up
to the cap). `price.recurring` and `price.discount` build quote lines. Lane
prices every cart in USD.

## Pitfalls

- **Freeze before checkout.** `quote.checkout()` on a quote that is not frozen
  throws `PaymentNotAdmitted` with `quote_not_frozen`. Call
  `quote.freeze({tool, args, ...})`, then `quote.checkout()`. A frozen quote
  refuses `add` with `quote_frozen`; a changed purchase needs a new quote id
  (or `freeze({newCheckout: true})` after a close).
- **One tool, one purchase: pass the lines to `freeze`, not to `add`.** The
  agent calls the tool again after the buyer approves, so the handler runs
  twice. An `add` before `freeze` in that handler throws `quote_frozen` on the
  second run. `quote.freeze({tool, args, lineItems})` (or `price` with `item`)
  answers the same frozen quote on a repeat; then `quote.checkout({autoClose:
  true})`. Use `add` only when several tools build one quote.
- **The shared cart key is the caller.** Every metered and variable paid tool
  of one `LanePayments` shares one cart per `sub`. Register every such tool
  before the first call. Two `LanePayments` of one merchant with different
  tool sets need different `variableBudget.name` values. A new tool, price or
  contract changes the cart, closes the old checkout and needs a new approval.
- **A variable `paidTool` needs a per-call maximum.** A metered tool declares
  exactly one of `unitsPerCall` or `maxUnitsPerCall`. A variable tool takes its
  maximum from `price.variable(..., {maxCentsPerCharge})`; `maxCentsPerCall`
  throws `TypeError`. The wrapper refuses a call that the remaining budget
  cannot cover with `reauthorization_required` before the handler runs. A
  top-up is a replacement mandate on the same checkout, which Lane verifies on
  the next call. After the wallet declines a top-up, a repeat of its
  `updatePricing` key gets `top_up_declined`, and the paid tool closes the
  checkout and returns the handoff of a new cart.
- **Evidence.** Every paid-tool charge carries the proof hash of the tool
  output, or the hash that the handler sets with
  `call.evidence(await computeProofHash(...))`, and the tool name. Lane refuses a
  charge on a line of another tool with `charge_invalid`. `computeProofHash` hashes the RFC
  8785 text of plain JSON and throws `TypeError` for a `Date`, a `Map` or
  `undefined`. Keep the evidence you hashed: return it from the
  `dispute.evidence_requested` handler. `updateChargeReceipt` replaces the
  proof hash of one charge later and keeps the old hash in
  `prior_proof_hashes`, and answers `dispute_open` while a dispute on the
  checkout is open.
- The shared checkout closes when the budget cannot pay for the cheapest
  call, on `lane.release(caller)`, on a wallet revoke, on a declined top-up,
  or at expiry. A handler error bills nothing and keeps it open.
- `resolveCallId` keys each paid-tool charge (default: the MCP `sessionId` and
  `requestId`), so a retry of one call bills once. Without a `sessionId`, as on
  a stateless transport, each call bills under a random key: return an id that
  the client repeats on a retry.
- Calls of one caller on the shared cart run one after the other in one
  process. A handler must not call another metered or variable paid tool for
  the same caller.

## Rules

- Authenticate the caller in your own middleware. Build
  `{sub, clientResource?}` from the verified claims of the request token, never
  from the token. Bind it with `lane.as(caller)`, or with
  `lane.fromContext(ctx)` and `resolveCaller`. Without a caller, every
  operation refuses with `caller_unauthenticated`. A checkout of another `sub`
  refuses with `owner_mismatch`. A background worker uses `lane.asMerchant()`.
- The SDK never derives the resource from a request header.
- A quote handle names one quote for its life. The quote id and the caller
  select the checkout. Read totals from the `QuoteSnapshot` that `add`,
  `remove`, `clear` and `items` return.
- A retry must match the signed cart: another tool refuses with
  `tool_contract_changed`, other arguments with `tool_arguments_changed`, a
  closed checkout with `checkout_closed`.
- An operation that the buyer has not approved, or that Lane refuses, throws
  `PaymentNotAdmitted`; return `err.result`. `lane.tool` and `lane.paidTool`
  catch it for you. Any other failed call throws `LanePaymentsError`, whose
  `code` is a `RefusalCode`, a request error code or an RPC status. Refusal
  codes carry no `ap2_` prefix.
- On `reauthorization_required` from `emitCharge`, return the response and
  retry with the same `idempotencyKey` after the buyer approves.
- A recurring line starts with `emitCharge` and keeps billing after `close`
  until `cancelSubscription` or `cancel`.
- `customerId` is your own opaque id for the user, never an email. Only
  `identities.update` moves its binding.

## The wallet handoff

A `payment_required` result lists `wallets[]`, each a `WalletOption`
`{wallet_id, name, checkout_url}` with a `tool` or an `approval_url`. The
agent passes the `checkout_url` to the wallet. The wallet calls
`mcp_payments.wallet.v1.CheckoutService` (`GetCheckout`, `SubmitApproval`,
`Decline`, `Revoke`) at the `checkout_url`. The processor pushes only
`checkout.reauthorization_requested` to the wallet. Card saving and approval
with no screen are wallet policy; the merchant surface has no card option. The
hosted wallet needs the buyer on its page for each new checkout.

## Webhooks

- The SDK handles the purchase webhooks of `WEBHOOK_EVENT_TYPES`: mandate,
  subscription, settlement, hold and dispute events. Register callbacks in
  `webhooks.on`, with `lane.webhooks.on(event, cb)`, or per delivery in
  `lane.webhooks.handle(req, callbacks)`. A handler gets `delivery.id` as its
  idempotency key.
- Lane signs by Standard Webhooks 1.0.0 (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`, a `whsec_` secret, 300 seconds of tolerance).
- Telemetry and OTLP log webhooks belong to the Lane Console, not the SDK.

- Optional, recommended: to let personal agents find your MCP server, serve
  `poppyManifest({resource, name, description})` as JSON at `POPPY_PATH`
  (`/.well-known/poppy.json`) on the host of `resource`.

## What this library does not do

- It never reads, stores or sends a card number or a CVC, and it refuses raw
  card keys in `extensions`.
- It serves no HTTP route, advertises no capability by default and wraps no MCP
  server.
- It never calls the wallet or the settlement backend of a processor.
- It never checks the mandate budget; the processor holds within it.
- It sends no telemetry.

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
  client checks a handoff against its own `supportedPaymentMethods`.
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
  define. Domain modules (`line-items/`, `checkout/`, `mandates/`, `signer/`,
  `webhooks/`) own explicit `toProto` and `fromProto` conversions directly
  against generated `@getonlane/mcp-payments-proto` messages without a generic
  reflection adapter. `transport/services.ts` holds the service descriptors
  and `<Service>Handlers` types, and `transport/connect.ts` holds `channelFor`,
  `processorClients`, `answerOf`, `refusedError`, and `LanePaymentsError`.
- The shared features (`transport`, `line-items`, `mandates`, `signer`,
  `checkout`, `webhooks`) co-locate their types with their runtime modules and
  never import `src/client/`.
- `src/client/` holds flat modules for the merchant SDK facade: `merchant.ts`,
  `base.ts`, `discovery.ts`, `charges.ts`, `pricing.ts`, `subscriptions.ts`,
  `settlement.ts`, `freeze-checkout.ts`, `quote.ts`, `clients.ts`,
  `paid-tool.ts`, `variable-paid-tool.ts`, `tool.ts`, `webhooks.ts`, and
  `create-lane-payments.ts`.
- `src/conformance/` holds the conformance suites and the SDK smoke checks:
  `specs.ts` (check catalogs and options), `harness.ts`, `merchant.ts` (the
  processor checks that run through `createLanePayments` and the merchant
  primitives), `processor-tier.ts` (the raw checks of the processor-tier
  services, which no merchant primitive reaches), `wallet-actor.ts` (the wallet
  that the processor suite plays at each `checkout_url`), `wallet-suite.ts`
  (`runWalletConformance` and its in-process processor), `webhook-receiver.ts`,
  `universal.ts` and `smoke.ts`, re-exported by `src/conformance.ts`.
- The SDK holds no engine and no store. Server implementations depend only on
  `@getonlane/mcp-payments-proto` and never import `@getonlane/mcp-payments`.

Modules import concrete files directly: there are no internal `index.ts`
barrels, no `src/entrypoints/` directory, and no pure type-only files that emit
empty `.js` stubs into `dist/`. Neither folders nor individual files form an
import cycle. `package.json` exports only `.` -> `src/index.ts` (minimal
merchant SDK surface), `./ap2`, `./signing`, `./providers`,
`./providers/conformance` -> `src/conformance.ts` (the processor suite, the
wallet suite and the packaged SDK smoke checks), and `./package.json`; there are no cross-boundary protocol or internal subpath exports.
`bin/mcp-payments-conformance.mjs` provides the executable
`mcp-payments-conformance` CLI (including `--smoke`), `.github/scripts/` holds
CI/release/mirror automation scripts, `examples/custom-processor/` provides a
standalone reference starter for the three mandate-only processor services plus
the wallet `CheckoutService` at each `checkout_url`, using only
`@getonlane/mcp-payments-proto`, and
`examples/multi-service-processor/` demonstrates single-port Connect router
multiplexing and split-process hosting behind Caddy or nginx.

## Development commands

- `pnpm typecheck` checks `src/`, `fixtures/`, `bin/`, `.github/scripts/`, `examples/`, and `templates/`.
- `pnpm test` runs the Vitest suite.
- `pnpm smoke` runs `mcp-payments-conformance --smoke` against built `dist/`.
- `pnpm build:dist` builds `dist/`.
- Wire contract: `@getonlane/mcp-payments-proto` owns `proto/mcp_payments/`,
  `buf.yaml`, and `pnpm proto:{lint,generate,check,breaking}`. A change to the
  wire updates `@getonlane/mcp-payments-proto` first; client codecs
  (`line-items/prices.ts`, `line-items/line-items.ts`, `checkout/checkout.ts`,
  `checkout/handoff.ts`, `checkout/delivery.ts`, `mandates/receipts.ts`) follow
  when their messages change.
