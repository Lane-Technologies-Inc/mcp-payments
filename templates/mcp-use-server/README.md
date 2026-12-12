# `mcp-use` Starter (`@getonlane/mcp-payments`)

Bootstrap an `mcp-use` 2.x server that charges for a tool with `@getonlane/mcp-payments`
(`lane.fromContext(ctx).requirePayment(...)` + `lane.registerTools(tools)`). Lane signs, stores, and settles
with your API key, so the server needs no keys or database of its own.

## Required setup (do this first)

1. **Create an org and API key** at `https://console.getonlane.com/onboarding?products=acceptance`.
   Save the sandbox key (`lane_org_sk_test_...`) as `LANE_API_KEY`. Your API key authenticates your org — no
   server domain claiming is required.
2. **Turn on sandbox payments.** In the Console under **Payouts**, press **Turn on sandbox payments** and confirm
   the sandbox merchant is approved. (For live payments, also complete **Turn on payments**, connect a payout bank,
   sign the PCI DSS SAQ A attestation, and use a live key `lane_org_sk_live_...`.)
3. **Implement caller authentication in `src/caller.ts`.** Implement `callerFromVerifiedToken` before you test
   paid calls or deploy: until then, every request with a bearer token fails closed. Verify the token with your
   authorization server and return `{sub, clientResource}` from its verified claims. `sub` is the user (Lane isolates
   carts and checkouts per `sub`), and optional `clientResource` is the calling agent's canonical HTTPS URL (for example
   its Client ID Metadata Document URL). Never pass the bearer token as either value.

## Run the server

For local sandbox development, `RESOURCE` defaults to `http://localhost:3000/mcp`:

```bash
LANE_API_KEY=lane_org_sk_test_... pnpm dev
```

When deploying (or running multiple MCP servers against Lane with one company API key), set `RESOURCE` to your public
HTTPS MCP endpoint URL and optionally set `LANE_CLIENT_ID` (generated when you register the server in the Lane Console,
forwarded via `headers: {'x-lane-client-id': LANE_CLIENT_ID}` — single-server setups and non-Lane processors do not
need it):

```bash
LANE_API_KEY=lane_org_sk_live_... \
LANE_CLIENT_ID=mcpc_... \
RESOURCE=https://mcp.example.com/mcp \
pnpm dev
```

The agent sends the same `cart_id` on the initial tool call and on the paid retry after the buyer approves the
checkout link.
