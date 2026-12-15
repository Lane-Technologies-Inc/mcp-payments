# Examples

Runnable examples for `@getonlane/mcp-payments` and `@getonlane/mcp-payments-proto`.

| Example | What it shows | Key files |
| --- | --- | --- |
| [`paid-tool/`](./paid-tool/) | Paid MCP tool using `@modelcontextprotocol/server` and `@getonlane/mcp-payments` | [`src/server.ts`](./paid-tool/src/server.ts), [`src/catalog.ts`](./paid-tool/src/catalog.ts), [`run-dev.mjs`](./paid-tool/run-dev.mjs) |
| [`multi-tool-quote/`](./multi-tool-quote/) | A fixed `lane.paidTool` beside a quote that spans tools: `quote(id).add`, then `freeze()` and `checkout()` | [`src/server.ts`](./multi-tool-quote/src/server.ts) |
| [`mcp-use-paid-tool/`](./mcp-use-paid-tool/) | Paid MCP tool built with `mcp-use` | [`src/server.ts`](./mcp-use-paid-tool/src/server.ts) |
| [`sandbox-server/`](./sandbox-server/) | Minimal Node HTTP MCP server charging against Lane sandbox with `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET` | [`server.mjs`](./sandbox-server/server.mjs) |
| [`custom-processor/`](./custom-processor/) | Standalone AP2 payment processor implementing `mcp_payments.processor.v1` using only `@getonlane/mcp-payments-proto` | [`src/server.ts`](./custom-processor/src/server.ts), [`provider.json`](./custom-processor/provider.json) |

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

For full copy-and-deploy project starters, see [`templates/`](../templates/).
