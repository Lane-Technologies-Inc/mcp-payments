# `@getonlane/mcp-payments`

Payments for any MCP server. Give a tool a price, and the library asks the
buyer to approve in a wallet before the tool runs. Lane holds the approved
amount, your server bills what it used, and Lane settles the money. Lane runs
each payment on AP2, so your server needs no protocol code.

[Guide](https://docs.getonlane.com/sell/guides/paid-tool) |
[API reference](https://docs.getonlane.com/api-reference/mcp-payments/overview) |
[npm](https://www.npmjs.com/package/@getonlane/mcp-payments) |
[Lane for MCPs](https://www.getonlane.com/mcps)

Use it to monetize an MCP server: charge per call, meter usage against a budget,
quote a larger job, or sell a subscription. It works with the official
TypeScript MCP SDK, and you can test in sandbox before you take live payments.

```bash
npm install @getonlane/mcp-payments
```

The SDK, `setup` and the conformance CLI work with `npm install --omit=optional`.
The `doctor` and `try` commands use optional dependencies included in a
standard install. Keep them enabled in development.

## First sandbox receipt in an empty directory

Use Node 22.18 or newer. The example listens on loopback and accepts sandbox credentials only. Its single tool costs $5 in test funds. Start in a new folder with no project files.

```bash
npm init -y
npm install @getonlane/mcp-payments @modelcontextprotocol/sdk@1.32.3 zod@4
cp -n node_modules/@getonlane/mcp-payments/starter/sandbox-starter.mjs server.mjs
printf '%s\n' '.env' 'node_modules/' '.lane-plan.json' >> .gitignore
npx @getonlane/mcp-payments setup --organization "Field Guide"
```

Open only the link you requested in your coding tool. Choose your organization or create one and confirm sandbox access. When setup returns, start the server.

```bash
npx @getonlane/mcp-payments doctor --paid sample_guide=fixed:500 --save .lane-plan.json
npx @getonlane/mcp-payments doctor --verify .lane-plan.json
node --env-file=.env server.mjs
```

In another terminal in the same directory, run the test and approve the sandbox checkout in the browser. Wait for the checkout and order IDs in the terminal.

```bash
npx @getonlane/mcp-payments try sample_guide --args '{}'
```

## Plan and check an existing server

Run `doctor` from the server package. It reads local JavaScript and TypeScript
without starting the server. The JSON report lists tool locations, likely paid
candidates, the detected framework and auth library, and matching source examples.

```bash
npx @getonlane/mcp-payments doctor
npx @getonlane/mcp-payments doctor --paid generate_report=fixed:500 --save .lane-plan.json
```

Save the plan **before editing**. In this example the agreed price is $5 per
report. Repeat `--paid NAME=PATTERN[:CENTS]` for each purchase. Doctor checks a
specified amount against the fixed price, unit rate, cap or recurring amount.
Omit cents for dynamic prices. Run `doctor --help` for all patterns. Unselected
tools stay unchanged. Keep the plan local and use a fresh filename for a new plan.

Reuse this server's sandbox credentials if you have them. Otherwise, run
`setup` with the project name and the environment file that doctor reported.

```bash
npx @getonlane/mcp-payments setup --organization "Reports" --env-file .env
```

Open the printed Lane Console link and choose the organization to connect. Keep the command
running until it reports that it saved both credentials. A stopped setup cannot resume.
If you did not confirm the link, run setup again. If you confirmed it but nothing was
saved, view or rotate the secret in the merchant's **Server settings** in Lane Console
and put both values in the file yourself. In a Git repository
the file must be untracked and ignored. Setup preserves unrelated settings and
refuses to replace existing Lane credentials. Load the file in the server process.

Adapt the returned examples to the existing registration, input schema and
verified auth. Register the paid wrapper as the handler. For mcp-use 2.x,
include the middleware from the framework example to forward retry metadata.

```bash
npx @getonlane/mcp-payments doctor --verify .lane-plan.json
```

Verification checks credential prefixes, line definitions, payment wrappers and
the original registrations and handlers of unselected tools. A failed check
returns a fix and exit status 1. The CLI reads the first available file among
`.env`, `.env.local`, `.dev.vars`, `.env.development.local` and `.env.development`.
Use `--env-file PATH` to select another file. Shell variables take precedence.

Static inspection works with literal tool names, direct wrappers and simple
adapters. Test free tools and fulfillment in sandbox, especially for dynamic
prices, generated registrations or custom middleware. For a fixed-price purchase
on a local server with sandbox credentials, run the following and approve the
printed link in your browser. The client retries the call and prints the item, the
total and the receipt. If the merchant cannot take cards yet, it stops and says so.

```bash
npx @getonlane/mcp-payments try generate_report --args '{"ticker":"ACME"}' --url http://127.0.0.1:4200/mcp
```

For authenticated tools, pass the **name** of a variable holding the MCP bearer
token with `--token-env MCP_TOKEN`. Never paste secrets into command arguments.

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
  `caller_unauthenticated`. For fixed sandbox purchases without login, use
  `resolveCaller: (_, lane) => lane.guestCaller()`. Pass the original request
  context to the wrapper. Clients must return `_meta["lane/guestRef"]` on retry
  and keep it private. Use a verified identity for live calls. The guest
  helper returns `null` outside the Lane sandbox, with dynamic request
  headers or with an authorization override. Overlapping guest retries
  are rejected within a single SDK process. Deduplicate side effects by
  `paid.checkoutId` in durable storage across workers and restarts.
- For local sandbox keys from `setup` or a new **Add merchant** sandbox in the
  Console, set `resource` to the URL of your local server. Lane compares
  the scheme, hostname and port to the first call to catch
  accidental key reuse. The caller supplies the URL, so this check cannot verify
  ownership. If you see `host_mismatch` after a restart, restore the original
  port or use `setup` with a new git-ignored `--env-file` for a separate key.
  For a deployed server, [verify the public HTTPS address](https://docs.getonlane.com/sell/guides/onboarding#add-your-server-address)
  in the Console.

## Choose a billing shape

| Shape | Use it when | The buyer approves |
| --- | --- | --- |
| Fixed `lane.paidTool` | each call has a known price | each call |
| Metered or variable `lane.paidTool` | calls draw on a budget | one budget per caller |
| `lane.tool` with a quote | a purchase spans tools, or you settle yourself | each frozen quote |

### 1. A fixed paid tool

One frozen cart per call. The first call returns `payment_required` and does
not run the handler. After the buyer approves, the retry bills the fixed line
first, as a claim of the approval. It runs the handler only when that charge is
new, then closes the checkout with the proof hash of the output. One approval
runs the handler at most once.

- A second call on the same approval runs no handler and returns
  `approval_replayed`, with the seconds to wait in `retry_after_seconds`.
- The handler has 14 minutes. After them the wrapper aborts `paid.signal`,
  cancels the checkout and returns `checkout_closed`, with nothing captured.
  Pass `paid.signal` to long work, and stop when it aborts.
- When a claim is 15 minutes old and the checkout is still open, the next call
  cancels the checkout and returns a new `payment_required`. A call that names
  one checkout, with a guest reference or from the `try` command, returns
  `checkout_closed` instead.
- A handler error or an `isError` result cancels the checkout. Lane releases
  the hold and captures nothing.
- A handler that throws `PaymentNotAdmitted` cancels the checkout too. The tool
  returns the refusal, or `checkout_closed` in place of an approval request.

Two limits apply. When the handler delivers and the close fails, the call after
the 15 minutes cancels that checkout, so the delivery stays unpaid. When the
checkout is cancelled while the handler delivers, the tool returns
`checkout_closed` and says that it delivered and billed nothing.

The wrapper retries a claim whose answer is lost, and the claim knows its own
call, so that call still runs the handler.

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
sets the name of the shared cart). The buyer approves it once. Each call
charges after the handler succeeds, with a hash of what the call delivered.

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
  `reauthorization_required` before the handler runs. The buyer approves a
  top-up, and the agent calls again. When the buyer declines the top-up, the
  call closes the checkout and asks for a new approval.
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

Settle with `emitCharge`, `close` (or `withReceipt`), `cancel`, `reverse` and
`updateReceipt`. A background worker uses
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
unit of `quantity`, and refuses an unknown or inactive price with
`line_item_unavailable`. A console product with an active price takes no
inline `price`. `lane.lineItems.sync` never changes a console product and
names its id in `refusedLineItemIds`.

## The wallet handoff

A `payment_required` result lists `wallets[]`. Each wallet has a
`checkout_url` and either an approval MCP `tool`, which the agent calls with
the `checkout_url`, or an `approval_url`, which the buyer opens. The list
holds only the payment methods of `supportedPaymentMethods` (default: the Lane
Wallet and the hosted card checkout), and the processor refuses an approval
from any other wallet.

```ts
import {LANE_WALLET} from '@getonlane/mcp-payments/providers';

const lane = createLanePayments({supportedPaymentMethods: [LANE_WALLET]});
``` The buyer
approves, and the agent calls the tool again. Card saving and approval
without a screen are wallet policy, not merchant options.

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

## Personal agent discovery

This step is optional. Personal agents look for `/.well-known/poppy.json` on a
domain before they act there (Personal Agent Protocol 1.0).
`poppyManifest({resource, name, description})` returns that document for your
MCP server. Serve it as JSON at `POPPY_PATH` on the host of `resource`. An
agent refuses the file when the host that serves it is not
`organization.domain`.

```ts
import {POPPY_PATH, poppyManifest} from '@getonlane/mcp-payments';

const resource = new URL('https://shop.example/mcp');
app.get(POPPY_PATH, (_req, res) => res.json(poppyManifest({resource, name: 'Shop', description: 'Buy analyst reports.'})));
```

## Subpaths

| Import | Holds |
| --- | --- |
| `@getonlane/mcp-payments` | `createLanePayments`, `price`, `defineLineItem`, `computeProofHash`, errors, webhooks |
| `@getonlane/mcp-payments/providers` | `defineProvider`, `LANE_PROCESSOR`, `LANE_WALLET`, `HOSTED_CARD_CHECKOUT`, for another processor or wallet |
| `@getonlane/mcp-payments/providers/conformance` | `runConformance`, `runWalletConformance`, the CLI checks |

A processor or a wallet builds on the wire contract in
`@getonlane/mcp-payments-proto` (`buf.build/lane/mcp-payments`).

## More

- Full docs: [docs.getonlane.com/sell/guides/paid-tool](https://docs.getonlane.com/sell/guides/paid-tool) and the [Payments Library reference](https://docs.getonlane.com/api-reference/mcp-payments/overview)
- [`templates/`](./templates/): seven runnable merchant servers, one per payment pattern (`nda-draft`, `document-translation`, `accessibility-audit`, `logo-design`, `image-credits`, `court-reservation`, `saas-subscription`), that run in sandbox with no token and deploy on Manufact
- [`examples/`](./examples/): focused examples, including OAuth wiring (`oauth-client-server`) and a custom processor (`multi-service-processor`)
- [`PROVIDERS.md`](./PROVIDERS.md): processors, wallets and conformance
- [`AGENTS.md`](./AGENTS.md): instructions for a coding agent
