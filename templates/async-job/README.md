# Async Job Starter (`@getonlane/mcp-payments`)

An `mcp-use` 2.x server that sells a job with a fixed price and bills it only when the job completes.
The buyer approves $25.00 before the job starts. Lane holds the money. The server bills the line and
closes the checkout when the report is ready. When the job fails, the server cancels the checkout and
Lane releases the hold.

| Tool | Price | What it does |
| --- | --- | --- |
| `start_audit` | $25.00, held | Freezes a fixed line, checks it out, and queues the job after approval. Answers a `job_id`. |
| `get_audit` | free | Answers the job status. On `completed` it bills and closes; on `failed` it cancels. |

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

1. `start_audit` calls `ctx.quote('audit:<audit_id>')`, then `freeze({item, price: 2500, tool, args})`,
   then `checkout()`. Until the buyer approves, the tool answers `payment_required` and queues nothing.
2. The agent calls `start_audit` again with the same arguments after approval. The checkout is now
   authorized. The server queues one job for that checkout and answers its `job_id`. A repeat answers
   the same job.
3. `get_audit` re-attaches to the authorized checkout by its id. On `completed` it calls
   `emitCharge({checkoutId, lineItemId, idempotencyKey})`, then
   `close({checkoutId, orderId, proofHash: computeProofHash(report)})`. On `failed` it calls
   `cancel({checkoutId, reason})`.

`get_audit` settles with `lane.fromContext(ctx)`, so Lane checks that the caller owns the checkout. A
background worker can settle the same job with `settleAudit(lane.asMerchant(), jobs, job)`. The merchant
client skips the owner check, so use it only in trusted code.

## Replace the stubs

- `createAuditQueue` in `src/jobs.ts` keeps jobs in memory and loses them on restart. Replace it with a
  durable queue that stores the `checkoutId` of each job.
- The audit function in `src/server.ts` answers a fixed text. Replace it with your worker.

`src/server.test.ts` runs in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete it or replace that import after you copy the template.
