# Examples

Runnable examples for `@getonlane/mcp-payments` and `@getonlane/mcp-payments-proto`.

| Example | What it shows | Key files |
| --- | --- | --- |
| [`paid-tool/`](./paid-tool/) | Paid MCP tool using `@modelcontextprotocol/server` and `@getonlane/mcp-payments` | [`src/server.ts`](./paid-tool/src/server.ts), [`src/catalog.ts`](./paid-tool/src/catalog.ts), [`run-dev.mjs`](./paid-tool/run-dev.mjs) |
| [`multi-tool-quote/`](./multi-tool-quote/) | A fixed `lane.paidTool` beside a quote that spans tools: `quote(id).add`, then `freeze()` and `checkout()` | [`src/server.ts`](./multi-tool-quote/src/server.ts) |
| [`mcp-use-paid-tool/`](./mcp-use-paid-tool/) | Paid MCP tool built with `mcp-use` | [`src/server.ts`](./mcp-use-paid-tool/src/server.ts) |
| [`sandbox-server/`](./sandbox-server/) | Minimal Node HTTP MCP server charging against Lane sandbox with `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET` | [`server.mjs`](./sandbox-server/server.mjs) |
| [`custom-processor/`](./custom-processor/) | Standalone AP2 payment processor implementing `mcp_payments.processor.v1` using only `@getonlane/mcp-payments-proto` | [`src/server.ts`](./custom-processor/src/server.ts), [`provider.json`](./custom-processor/provider.json) |
| [`multi-service-processor/`](./multi-service-processor/) | Custom payment processor for `@getonlane/mcp-payments`, on a single port or split behind Caddy/Nginx | [`src/services.ts`](./multi-service-processor/src/services.ts), [`src/single-port.ts`](./multi-service-processor/src/single-port.ts), [`src/split-processes.ts`](./multi-service-processor/src/split-processes.ts) |
| [`oauth-client-server/`](./oauth-client-server/) | OAuth 2.1 protected `mcp-use` 2.x paid MCP server (RFC 9728 metadata, fail-closed `jose` JWT verifier, built-in sandbox-only dev authorization server) paired with a reusable MCP OAuth 2.1 client (DCR, PKCE S256, CIMD, refresh rotation, `client_credentials`) | [`src/oauth-client.ts`](./oauth-client-server/src/oauth-client.ts), [`src/oauth-verifier.ts`](./oauth-client-server/src/oauth-verifier.ts), [`src/app.ts`](./oauth-client-server/src/app.ts) |

## Quick commands

Run from the repository root after `pnpm install && pnpm build`:

```bash
# Run the local paid-tool demo server
pnpm dev

# Run the sandbox MCP server against Lane with your sandbox server credentials
LANE_CLIENT_ID=mcpc_... LANE_CLIENT_SECRET=mcps_test_... node examples/sandbox-server/server.mjs

# Validate all examples and package tests
pnpm test
```

The sandbox server answers `payment_required` on `127.0.0.1`, but its checkout link answers 404: the hosted card
checkout page refuses checkouts from a server that the Lane Console does not know, and the Console accepts only a
public `https` URL with no port. To pay, forward a public `https` URL to the server with a tunnel, set
`LANE_MERCHANT_RESOURCE` to it with the `/mcp` path, and add it in the Console as the templates describe.

For full copy-and-deploy project starters, see [`templates/`](../templates/).
