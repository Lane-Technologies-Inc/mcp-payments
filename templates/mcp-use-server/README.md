# `mcp-use` Starter (`@getonlane/mcp-payments`)

Bootstrap an `mcp-use` 2.x server that charges for a tool with `@getonlane/mcp-payments`
(`lane.fromContext(ctx).startBillingSession(...)` + `lane.registerTools(tools)`). Lane signs, stores, and settles
with your per-server `clientId` and `clientSecret`, so the server needs no keys or database of its own.

## Required setup (do this first)

1. **Create a server credential** at `https://console.getonlane.com/keys`.
   Create a sandbox server credential and save `LANE_CLIENT_ID` (`mcpc_...`) and `LANE_CLIENT_SECRET` (`mcps_test_...`).
   Each credential isolates one MCP server — no server domain claiming is required.
2. **Turn on sandbox payments.** In the Console under **Payouts**, press **Turn on sandbox payments** and confirm
   the sandbox merchant is approved. (For live payments, also complete **Turn on payments**, connect a payout bank,
   sign the PCI DSS SAQ A attestation, and create a live server credential with `mcps_live_...`.)
3. **Implement caller authentication in `src/caller.ts`.** Implement `callerFromVerifiedToken` before you test
   paid calls or deploy: until then, every request with a bearer token fails closed. Verify the token with your
   authorization server and return `{sub, clientResource}` from its verified claims. `sub` is the user (Lane isolates
   billing sessions and checkouts per `sub`), and optional `clientResource` is the calling agent's canonical HTTPS URL
   (for example its Client ID Metadata Document URL). Never pass the bearer token as either value.

## Run the server

For local sandbox development, `RESOURCE` defaults to `http://localhost:3000/mcp`:

```bash
LANE_CLIENT_ID=mcpc_... LANE_CLIENT_SECRET=mcps_test_... pnpm dev
```

When deploying to production, set `RESOURCE` to your public HTTPS MCP endpoint URL and use your live server credential:

```bash
LANE_CLIENT_ID=mcpc_... \
LANE_CLIENT_SECRET=mcps_live_... \
RESOURCE=https://mcp.example.com/mcp \
pnpm dev
```

The agent sends the same `cart_id` on the initial tool call and on the paid retry after the buyer approves the
checkout link.
