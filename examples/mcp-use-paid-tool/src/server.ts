import {randomUUID} from 'node:crypto';
import {MCPServer} from 'mcp-use';
import {createLanePayments, type CallerIdentity} from '@getonlane/mcp-payments';
import {exportPublicJwks, type LaneKeyPair} from '@getonlane/mcp-payments/signing';
import {type RequestHeaders} from '@getonlane/mcp-payments/providers';
import {z} from 'zod';

export type McpUsePaidToolOptions = {
  resource: URL;
  clientId?: string;
  clientSecret?: string;
  headers?: RequestHeaders;
  signingKeys: LaneKeyPair;
  authenticateRequest: (req: Request) => CallerIdentity | null | Promise<CallerIdentity | null>;
  resolveCaller?: (ctx: unknown) => CallerIdentity | null | Promise<CallerIdentity | null>;
};

export type McpUsePaidToolServer = {
  fetch(request: Request): Promise<Response>;
  listen(port?: number, options?: {host?: string}): Promise<{port: number; url: string}>;
  close(): Promise<void>;
};

/**
 * Reference Paid-Tool MCP server built on `mcp-use` + `@getonlane/mcp-payments`
 * with ZERO framework adapters, ZERO catalog uploads, and ZERO shopping carts.
 */
export function createMcpUsePaidToolServer(opts: McpUsePaidToolOptions): McpUsePaidToolServer {
  const server = new MCPServer({
    name: 'lane-paid-tool-mcp-use',
    version: '0.1.0',
    instructions: 'Paid-tool MCP server built with mcp-use and @getonlane/mcp-payments (zero-adapter).',
  });

  const resolveCallerFromCtx = async (ctx: unknown): Promise<CallerIdentity | null> => {
    if (opts.resolveCaller) return opts.resolveCaller(ctx);
    const req = (ctx as {req?: {raw?: Request}} | undefined)?.req?.raw;
    return req ? opts.authenticateRequest(req) : null;
  };

  const lane = createLanePayments({
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    headers: opts.headers,
    resource: opts.resource,
    signingKeys: opts.signingKeys,
    resolveCaller: resolveCallerFromCtx,
  });

  const listModels = {name: 'list_models', description: 'List available analysis models (free tool).'};
  const runAnalysis = {
    name: 'run_analysis',
    description: 'Run a paid analysis job ($2 fast / $10 deep).',
    schema: z.object({
      dataset: z.string().min(1),
      model: z.enum(['fast', 'deep']).default('fast'),
      quote_id: z.string().min(1).describe('Your id for this purchase. Send the same id on the retry after approval; a changed purchase needs a new id.'),
    }),
  };
  const jwksPath = new URL(lane.capability().signing_jwks_uri!).pathname;
  server.get(jwksPath, async (c) => c.json(await exportPublicJwks(opts.signingKeys)));

  server.tool(
    listModels,
    async () => ({content: [{type: 'text', text: JSON.stringify({models: ['fast', 'deep']})}]}),
  );

  server.tool(
    runAnalysis,
    lane.paidTool<z.output<typeof runAnalysis.schema>>(
      {
        name: runAnalysis.name,
        description: runAnalysis.description,
        inputSchema: z.toJSONSchema(runAnalysis.schema) as Record<string, unknown>,
        price: (args) => (args.model === 'deep' ? 1000 : 200),
      },
      (args) => `Analysis job_${randomUUID().slice(0, 8)} completed for ${args.dataset} (${args.model}).`,
    ),
  );

  return {
    fetch: server.getHandler() as unknown as (req: Request) => Promise<Response>,
    async listen(port = 0, options) {
      const host = options?.host ?? '127.0.0.1';
      await server.listen(port);
      const boundPort = (server as unknown as {serverPort?: number}).serverPort ?? port;
      return {port: boundPort, url: `http://${host}:${boundPort}/mcp`};
    },
    async close() {
      await server.close();
    },
  };
}
