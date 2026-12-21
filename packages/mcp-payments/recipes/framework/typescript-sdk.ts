import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';

// Keep the existing server and schema. Use z.toJSONSchema(schema) for the Lane definition.
export function register(server: McpServer, paid: (args: {topic: string}, extra: unknown) => Promise<McpToolResult>) {
  // Keep inputSchema: {} even on tools with no arguments to preserve request metadata.
  const schema = z.object({topic: z.string()});
  server.registerTool('report', {inputSchema: schema}, paid);
}
