import type {McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';

// Pass initialize(paid) to createMcpHandler in the existing route. Keep withMcpAuth and
// GET/POST/DELETE exports intact. Persist retry IDs across stateless metered calls.
export function initialize(paid: (args: {topic: string}, extra: unknown) => Promise<McpToolResult>) {
  const options = {inputSchema: {topic: z.string()}};
  return (server: {registerTool(name: string, config: typeof options, handler: typeof paid): unknown}) => {
    server.registerTool('report', options, paid);
  };
}
