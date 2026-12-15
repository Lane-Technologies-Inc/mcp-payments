# Credit Top-Up Starter (`@getonlane/mcp-payments`)

An `mcp-use` 2.x server that keeps its own credit balance per caller. Credit-gated tools spend credits.
The agent buys credits with a fixed-price paid tool. When the balance is short, a tool answers a normal
result that tells the agent to call `buy_credits`.

| Tool | Price | What it does |
| --- | --- | --- |
| `buy_credits` | $5.00 for 100 credits, $40.00 for 1,000 | Adds the pack to the balance of the paying caller. |
| `extract_website` | 5 credits | Spends credits, or answers `insufficient_credits` with the packs. |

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

1. `buy_credits` is a fixed `lane.paidTool`. The first call answers `payment_required` and runs no
   handler. After approval, the retry runs the handler, and the wrapper bills the line and closes the
   checkout with the proof hash of the output.
2. The handler adds the credits to `paid.caller.sub`, keyed by `paid.checkoutId`, so one checkout grants
   its credits once.
3. The quote id of a fixed paid tool is `buy_credits:<sha256 of the arguments>`. The `purchase_id`
   argument makes two purchases of one pack two carts. Send the same `purchase_id` only on the retry
   after approval. After a purchase completes, a call with the same arguments freezes a new checkout,
   which needs a new approval.
4. `extract_website` spends 5 credits. When the balance is short, it answers `insufficient_credits` with
   `next_step` and the packs. It opens no checkout.

## Replace the stubs

- `createCreditLedger` in `src/credits.ts` keeps balances in memory. Replace it with a durable store that
  grants each purchase key once and spends with one atomic check.
- The `extractPage` function in `src/server.ts` answers fixed data. Replace it with your extractor.

`src/server.test.ts` runs in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete it or replace that import after you copy the template.
