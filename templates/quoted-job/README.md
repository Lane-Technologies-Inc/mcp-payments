# Quoted Job Starter (`@getonlane/mcp-payments`)

An `mcp-use` 2.x server that quotes a job, holds up to the quote, and bills the final amount only when the
buyer accepts the delivery. The final amount is never more than the quote.

| Tool | Price | What it does |
| --- | --- | --- |
| `quote_integration` | free | Answers `quote_cents` and the acceptance `criteria` for a spec. |
| `start_job` | up to the quote, held | Freezes a variable line capped at the quote and checks it out. |
| `accept_delivery` | the final amount | Bills and closes when every criterion passes; else answers `revise`. |
| `cancel_job` | free | Cancels the checkout and releases the hold. |

## Required setup

1. **Create a server credential** at `https://console.getonlane.com/keys`. Save `LANE_CLIENT_ID`
   (`mcpc_...`) and `LANE_CLIENT_SECRET` (`mcps_test_...`).
2. **Turn on sandbox payments** in the Console under **Payouts**.
3. **Implement `callerFromVerifiedToken` in `src/caller.ts`.** Until you do, every request with a bearer
   token fails closed. Return `{sub, clientResource}` from the verified claims, never the token.

## Run the server

```bash
LANE_CLIENT_ID=mcpc_... LANE_CLIENT_SECRET=mcps_test_... pnpm dev
```

For production, set `RESOURCE` to your public HTTPS MCP URL and use a live credential (`mcps_live_...`).

## How it bills

1. `quote_integration` computes the quote from the spec. `start_job` computes it again from the same spec.
   The server never takes an amount from the agent.
2. `start_job` calls `ctx.quote('job:<job_id>')`, then
   `freeze({item, price: price.variable(terms, {maxCentsPerCharge: quote}), maximumTotalCents: quote, tool, args})`,
   then `checkout()`. Set `maximumTotalCents`: a variable line expects 0 cents, and Lane sets the maximum
   to the expected total when you send none.
3. Your worker records the delivery with `book.deliver(sub, jobId, {artifact, amountCents, checks})`. The
   book refuses an amount below 1 cent or above the quote.
4. `accept_delivery` answers `revise` with the failed criteria and bills nothing when a check fails. When
   every check passes, it re-attaches with `lane.fromContext(ctx).quote('job:<job_id>')`, calls
   `emitCharge({lineItemId, amountCents, idempotencyKey})`, then `close({proofHash})` with the proof hash
   of the artifact.
5. `cancel_job` calls `cancel()` on the same quote handle. It works before and after approval. After
   acceptance, Lane refuses it with `checkout_closed`.

## Replace the stubs

- `createJobBook` in `src/jobs.ts` keeps jobs in memory. Replace it with a durable store.
- `quoteIntegration` in `src/tools.ts` uses a fixed rate. Replace it with your pricing.

`src/server.test.ts` runs in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete it or replace that import after you copy the template.
