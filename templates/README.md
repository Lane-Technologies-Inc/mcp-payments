# Starter Templates

Copy-and-deploy project templates for building paid MCP servers or custom AP2 payment processors.

| Template | Use case | Key files |
| --- | --- | --- |
| [`mcp-use-server/`](./mcp-use-server/) | Deployable `mcp-use` 2.x MCP server with paid tools, startup config validation, and caller auth scaffold | [`src/server.ts`](./mcp-use-server/src/server.ts), [`src/config.ts`](./mcp-use-server/src/config.ts), [`src/caller.ts`](./mcp-use-server/src/caller.ts) |
| [`oauth-client-server/`](./oauth-client-server/) | OAuth 2.1 protected `mcp-use` 2.x paid MCP server (RFC 9728 metadata, fail-closed `jose` JWT verifier, built-in local dev AS) paired with a reusable MCP OAuth 2.1 client (DCR, PKCE S256, CIMD, refresh rotation, `client_credentials`) | [`src/oauth-client.ts`](./oauth-client-server/src/oauth-client.ts), [`src/oauth-verifier.ts`](./oauth-client-server/src/oauth-verifier.ts), [`src/oauth-dev-server.ts`](./oauth-client-server/src/oauth-dev-server.ts), [`src/app.ts`](./oauth-client-server/src/app.ts) |
| [`rec-court-mcp/`](./rec-court-mcp/) | Deployable `mcp-use` 2.x public court booking MCP wired to live `api.rec.us`, optional Browser Use v4 checkout, fixed-price `lane.paidTool` day passes, multi-tool `BillingSession` booking (`lane.tool` + `startBillingSession`), SEP-1865 MCP Apps UIs, `lane.webhooks.on` dispute handling, and cancellation refunds | [`src/app.ts`](./rec-court-mcp/src/app.ts), [`src/ui.ts`](./rec-court-mcp/src/ui.ts), [`src/rec-api.ts`](./rec-court-mcp/src/rec-api.ts), [`src/browser-use.ts`](./rec-court-mcp/src/browser-use.ts), [`src/courts.ts`](./rec-court-mcp/src/courts.ts) |
| [`multi-service-processor/`](./multi-service-processor/) | Custom AP2 processor serving `mcp_payments.processor.v1` on a single port or split behind Caddy/Nginx | [`src/services.ts`](./multi-service-processor/src/services.ts), [`src/single-port.ts`](./multi-service-processor/src/single-port.ts), [`src/split-processes.ts`](./multi-service-processor/src/split-processes.ts) |

Each template directory contains its own `package.json` and `README.md` with standalone setup instructions.
