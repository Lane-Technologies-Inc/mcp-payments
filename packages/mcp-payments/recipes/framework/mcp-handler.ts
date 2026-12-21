import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';

// Pass initialize(paid) to createMcpHandler in the existing route. Keep withMcpAuth and
// GET/POST/DELETE exports intact. Persist retry IDs across stateless metered calls.
export function initialize(paid: (args: {topic: string}, extra: unknown) => Promise<McpToolResult>) {
  return (server: McpServer) => {
    server.registerTool('report', {inputSchema: {topic: z.string()}}, paid);
  };
}
