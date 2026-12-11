# Starter Templates

Copy-and-deploy project templates for building paid MCP servers or custom AP2 payment processors.

| Template | Use case | Key files |
| --- | --- | --- |
| [`mcp-use-server/`](./mcp-use-server/) | Deployable `mcp-use` 2.x MCP server with paid tools, startup config validation, and caller auth scaffold | [`src/server.ts`](./mcp-use-server/src/server.ts), [`src/config.ts`](./mcp-use-server/src/config.ts), [`src/caller.ts`](./mcp-use-server/src/caller.ts) |
| [`multi-service-processor/`](./multi-service-processor/) | Custom AP2 processor serving `mcp_payments.processor.v1` on a single port or split behind Caddy/Nginx | [`src/services.ts`](./multi-service-processor/src/services.ts), [`src/single-port.ts`](./multi-service-processor/src/single-port.ts), [`src/split-processes.ts`](./multi-service-processor/src/split-processes.ts) |

Each template directory contains its own `package.json` and `README.md` with standalone setup instructions.
