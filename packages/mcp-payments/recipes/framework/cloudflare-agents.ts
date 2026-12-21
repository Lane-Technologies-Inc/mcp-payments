import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';

// Call register(this, paid) in McpAgent.init(). Construct Lane from this.env bindings and
// enable nodejs_compat. Use verified this.props for identity, scoped to this agent.
export function register(agent: {server: McpServer}, paid: (args: {topic: string}, extra: unknown) => Promise<McpToolResult>) {
  agent.server.registerTool('report', {inputSchema: {topic: z.string()}}, paid);
}
