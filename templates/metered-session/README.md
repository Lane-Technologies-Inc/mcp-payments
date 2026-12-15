# Metered Session Starter (`@getonlane/mcp-payments`)

An `mcp-use` 2.x server with several metered and variable paid tools that share one budget per caller.
The buyer approves the budget once. Each call bills after its handler succeeds, and each charge carries a
proof hash of what the call returned.

| Tool | Price | What it does |
| --- | --- | --- |
| `search` | $0.02 per query, plus $0.01 per result (at most 10) | Searches and bills the results it found. |
| `extract` | $0.05 per field, at most $0.25 per page | Extracts fields from a page and bills in cents. |
| `finish_task` | free | Closes the budget with `lane.release(caller)`. |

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

1. `createLanePayments({variableBudget: {name: 'research', maximumTotalCents: 500}})` gives every metered
   and variable paid tool one cart per caller, quote id `paid@research`. The first call of any tool
   answers `payment_required` for $5.00 and runs no handler.
2. `search` is `price.metered` in the unit `result` with `maxUnitsPerCall: 10` and a `callFee` in the unit
   `call`. The fee bills on every call. The handler calls `call.charge({units})` only when it found
   results: a metered charge needs at least one unit, and `call.charge({units: 0})` throws `RangeError`.
3. `extract` is `price.variable` with `maxCentsPerCharge: 25`. The handler calls `call.charge({cents})`.
   `call.charge({cents: 0})` bills nothing.
4. Each handler calls `call.evidence(computeProofHash(...))`. Every charge of that call carries the hash.
5. A call that the rest of the budget cannot cover answers `reauthorization_required` before the handler
   runs. The checkout closes when the rest cannot pay for the least call, or on `finish_task`. The next
   call asks for a new approval.

The `mcp-use` request context type has no MCP `sessionId` or `requestId`. The default `resolveCallId`
then answers no id, so each call bills under a new key and a retried call bills again. To dedupe retries,
set `resolveCallId` to an id that the client repeats on a retry.

## Replace the stubs

- The `research` object in `src/server.ts` answers fixed data. Replace `search` and `extract` with your
  backends.

`src/server.test.ts` runs in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete it or replace that import after you copy the template.
