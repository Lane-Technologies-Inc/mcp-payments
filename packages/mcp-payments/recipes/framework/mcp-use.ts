import {AsyncLocalStorage} from 'node:async_hooks';
import type {MCPServer} from 'mcp-use';
import type {McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';

// Install this middleware once. mcp-use 2.x gives the middleware the retry metadata,
// but omits it from the handler context. Preserve verified auth on that context.
export function register(server: MCPServer, paid: (args: {topic: string}, ctx: unknown) => Promise<McpToolResult>) {
  const metadata = new AsyncLocalStorage<unknown>();
  server.use('mcp:tools/call', (ctx, next) => metadata.run(ctx.params._meta, next));
  const schema = z.object({topic: z.string()});
  // Keep description and z.toJSONSchema(schema) identical in the Lane definition.
  server.tool({name: 'report', description: 'Build a report', schema},
    (args, ctx) => paid(args, Object.assign(ctx, {_meta: metadata.getStore()})));
}
