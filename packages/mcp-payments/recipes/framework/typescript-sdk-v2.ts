import type {McpServer} from '@modelcontextprotocol/server';
import type {McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';

// Keep the existing server and schema. Use z.toJSONSchema(z.object(schema)) for the Lane definition.
export function register(server: McpServer, paid: (args: {topic: string}, extra: unknown) => Promise<McpToolResult>) {
  // Use inputSchema: {} for tools with no arguments so the second parameter carries metadata.
  const schema = {topic: z.string()};
  server.registerTool('report', {inputSchema: schema}, paid);
}
