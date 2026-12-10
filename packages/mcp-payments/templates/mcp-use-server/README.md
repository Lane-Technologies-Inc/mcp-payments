# `mcp-use` Starter (`@getonlane/mcp-payments`)

Bootstrap an `mcp-use` 2.x server that charges for one tool with `@getonlane/mcp-payments`
(`lane.fromContext(ctx).requirePayment(...)` + `lane.registerTools(tools)`). Lane signs, stores and settles
with your API key, so the server needs no keys of its own. Each payment call is one HTTP call to Lane; the
server holds no store.

```bash
LANE_API_KEY=sk_test_... pnpm dev
```

Implement `callerFromVerifiedToken` in `src/caller.ts` before you deploy: until then, every request with a
bearer token fails. Verify the token with your authorization server and answer `{sub, clientId}` from its
claims. `sub` is the user, and Lane gives each `sub` its own carts and checkouts. `clientId` is the OAuth client
id of the agent; it is not a secret, and the library sends it to Lane. Never use the token as either value.

Set `RESOURCE` to the public URL of your MCP endpoint. The agent sends the same `cart_id` on the first call and
on the paid retry after the buyer approves.
