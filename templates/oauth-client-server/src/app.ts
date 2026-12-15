/**
 * @file OAuth 2.1 protected `mcp-use` MCP server wired to `@getonlane/mcp-payments` with RFC 9728 Protected Resource
 * Metadata, fail-closed `jose` JWT verification, per-tool scope checks, and optional built-in local dev OAuth 2.1 AS.
 */

import type {JSONWebKeySet} from 'jose';
import {MCPServer} from 'mcp-use';
import {
  createLanePayments,
  exportPublicJwks,
  price,
  type LaneKeyPair,
  type LanePayments,
  type McpToolResult,
  type RequestHeaders,
} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {createDevOAuthServer, type DevOAuthClientSeed, type DevOAuthServer} from './oauth-dev-server.js';
import {
  canonicalResourceUri,
  protectedResourceMetadataPath,
  type ProtectedResourceMetadata,
  type VerifiedOAuthCaller,
} from './oauth-types.js';
import {authenticateOAuthRequest, createOAuthTokenVerifier, type OAuthTokenVerifier} from './oauth-verifier.js';

/** Options accepted by `createOAuthPaidServer`. */
export type OAuthPaidServerOptions = {
  readonly resource: URL;
  readonly apiKey?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly headers?: RequestHeaders;
  readonly signingKeys?: LaneKeyPair;
  readonly webhookSecret?: string;
  readonly oauth?: {
    readonly issuer: string;
    readonly jwksUri?: URL;
    readonly jwks?: JSONWebKeySet;
    readonly scopesSupported?: readonly string[];
    readonly requiredScopes?: readonly string[];
    readonly fetchImpl?: typeof fetch;
  };
  readonly devAuthServer?:
    | boolean
    | {
        readonly defaultSubject?: string;
        readonly clients?: readonly DevOAuthClientSeed[];
        readonly accessTokenTtlSeconds?: number;
        readonly now?: () => number;
      };
  readonly fetchImpl?: typeof fetch;
};

/** Running handle returned by `createOAuthPaidServer`. */
export type OAuthPaidServer = {
  readonly server: MCPServer;
  readonly payments: LanePayments;
  readonly verifier: OAuthTokenVerifier;
  readonly protectedResourceMetadata: ProtectedResourceMetadata;
  readonly devAuthServer: DevOAuthServer | null;
  readonly fetch: (request: Request) => Promise<Response>;
  listen(port?: number, options?: {readonly host?: string}): Promise<void>;
  close(): Promise<void>;
};

const ANALYSIS_SCHEMA = z.object({
  topic: z.string().min(1).max(160).describe('Subject to analyze ($2.50 fixed price).'),
  session_id: z
    .string()
    .min(1)
    .optional()
    .describe('Optional billing session id; reuse the same id on retry after payment approval.'),
});

const METERED_JOB_SCHEMA = z.object({
  session_id: z.string().min(1).describe('Stable billing session id for this metered job.'),
  items: z.array(z.string().min(1)).min(1).max(10).describe('Items to process at $0.50 per item.'),
});

function jsonResult(data: Record<string, unknown>): McpToolResult {
  return {
    content: [{type: 'text', text: JSON.stringify(data, null, 2)}],
    structuredContent: data,
  };
}

function scopeErrorResult(missingScope: string): McpToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            error: 'insufficient_scope',
            required_scope: missingScope,
            message: `Re-authorize your OAuth token with scope "${missingScope}" to invoke this tool.`,
          },
          null,
          2,
        ),
      },
    ],
  };
}

/**
 * Builds an OAuth 2.1 protected `mcp-use` MCP server with RFC 9728 discovery, `jose` JWT verification bound to
 * `opts.resource`, and `@getonlane/mcp-payments` fixed and metered paid tools isolated per verified OAuth `sub`.
 */
export async function createOAuthPaidServer(opts: OAuthPaidServerOptions): Promise<OAuthPaidServer> {
  const canonicalResource = canonicalResourceUri(opts.resource);
  const scopesSupported = [...new Set(opts.oauth?.scopesSupported ?? ['mcp:tools', 'mcp:payments'])];
  const baseRequiredScopes = [...new Set(opts.oauth?.requiredScopes ?? ['mcp:tools'])];

  let devAuthServer: DevOAuthServer | null = null;
  if (!opts.oauth && opts.devAuthServer !== false) {
    const devOpts = typeof opts.devAuthServer === 'object' ? opts.devAuthServer : {};
    devAuthServer = await createDevOAuthServer({
      issuer: opts.resource.origin,
      allowedResources: [canonicalResource],
      supportedScopes: scopesSupported,
      ...(devOpts.defaultSubject ? {defaultSubject: devOpts.defaultSubject} : {}),
      ...(devOpts.clients ? {clients: devOpts.clients} : {}),
      ...(devOpts.accessTokenTtlSeconds ? {accessTokenTtlSeconds: devOpts.accessTokenTtlSeconds} : {}),
      ...(devOpts.now ? {now: devOpts.now} : {}),
    });
  }

  const issuer = opts.oauth?.issuer ?? devAuthServer?.issuer;
  if (!issuer) {
    throw new TypeError('createOAuthPaidServer requires either `oauth` configuration or `devAuthServer` enabled');
  }

  const verifier = createOAuthTokenVerifier({
    issuer,
    resource: opts.resource,
    ...(opts.oauth?.jwks ? {jwks: opts.oauth.jwks} : {}),
    ...(opts.oauth?.jwksUri ? {jwksUri: opts.oauth.jwksUri} : {}),
    ...(!opts.oauth && devAuthServer ? {jwks: devAuthServer.jwks} : {}),
    requiredScopes: baseRequiredScopes,
    ...(opts.oauth?.fetchImpl ? {fetchImpl: opts.oauth.fetchImpl} : {}),
  });

  const protectedResourceMetadata: ProtectedResourceMetadata = {
    resource: canonicalResource,
    authorization_servers: [verifier.issuer],
    scopes_supported: scopesSupported,
    bearer_methods_supported: ['header'],
    resource_name: 'Lane OAuth Paid MCP Template',
  };

  const verifiedCallers = new WeakMap<Request, VerifiedOAuthCaller>();

  const readRequest = (ctx: unknown): Request | null =>
    (ctx as {request?: {raw?: Request}; req?: {raw?: Request}} | undefined)?.request?.raw ??
    (ctx as {req?: {raw?: Request}} | undefined)?.req?.raw ??
    null;

  const resolveVerifiedCaller = async (ctx: unknown): Promise<VerifiedOAuthCaller | null> => {
    const req = readRequest(ctx);
    if (!req) return null;
    const cached = verifiedCallers.get(req);
    if (cached) return cached;
    const result = await authenticateOAuthRequest(req, verifier, baseRequiredScopes);
    if (!result.ok) return null;
    verifiedCallers.set(req, result.caller);
    return result.caller;
  };

  const basicAuthHeader =
    opts.clientId && opts.clientSecret
      ? `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')}`
      : undefined;

  const mergedHeaders: RequestHeaders | undefined = basicAuthHeader
    ? typeof opts.headers === 'function'
      ? async (ctx) => ({
          authorization: basicAuthHeader,
          ...(await (opts.headers as Exclude<RequestHeaders, Readonly<Record<string, string | undefined>>>)(ctx)),
        })
      : {authorization: basicAuthHeader, ...(opts.headers ?? {})}
    : opts.headers;

  const lane = createLanePayments({
    ...(!basicAuthHeader && opts.apiKey ? {apiKey: opts.apiKey} : {}),
    ...(mergedHeaders ? {headers: mergedHeaders} : {}),
    resource: opts.resource,
    ...(opts.signingKeys ? {signingKeys: opts.signingKeys} : {}),
    ...(opts.fetchImpl ? {fetchImpl: opts.fetchImpl} : {}),
    resolveCaller: async (ctx) => {
      const caller = await resolveVerifiedCaller(ctx);
      if (!caller) return null;
      return {
        sub: caller.sub,
        ...(caller.clientResource ? {clientResource: caller.clientResource} : {}),
      };
    },
    ...(opts.webhookSecret ? {webhooks: {secret: opts.webhookSecret}} : {}),
  });

  const mcpPath = opts.resource.pathname === '/' ? '/mcp' : opts.resource.pathname.replace(/\/+$/, '');
  const server = new MCPServer({
    name: 'lane-oauth-paid-mcp',
    version: '0.1.0',
    basePath: mcpPath,
    instructions:
      'OAuth 2.1 protected MCP server wired to @getonlane/mcp-payments. Authenticate with OAuth 2.1 (discoverable via /.well-known/oauth-protected-resource), inspect your verified identity with whoami, run a fixed-price paid analysis with run_analysis, or run a metered job with start_metered_job.',
  });

  server.get('/health', (c) =>
    c.json({
      ok: true,
      service: 'lane-oauth-paid-mcp',
      resource: canonicalResource,
      oauth_issuer: verifier.issuer,
      dev_auth_server: Boolean(devAuthServer),
      scopes_supported: scopesSupported,
    }),
  );

  const prmPath = protectedResourceMetadataPath(opts.resource);
  const corsHeaders = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, mcp-session-id, mcp-protocol-version',
    'access-control-expose-headers': 'WWW-Authenticate, Mcp-Session-Id',
  };
  const withCors = (res: Response): Response => {
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(corsHeaders)) out.headers.set(k, v);
    return out;
  };
  const servePrm = () =>
    Response.json(protectedResourceMetadata, {headers: {'cache-control': 'no-store', ...corsHeaders}});
  server.get(prmPath, servePrm);
  server.app.options(prmPath, () => new Response(null, {status: 204, headers: corsHeaders}));
  if (prmPath !== '/.well-known/oauth-protected-resource') {
    server.get('/.well-known/oauth-protected-resource', servePrm);
    server.app.options('/.well-known/oauth-protected-resource', () => new Response(null, {status: 204, headers: corsHeaders}));
  }

  if (opts.signingKeys) {
    const jwksPath = new URL(lane.capability().signing_jwks_uri!).pathname;
    const keys = opts.signingKeys;
    server.get(jwksPath, async (c) => c.json(await exportPublicJwks(keys)));
  }

  if (opts.webhookSecret) {
    server.post('/webhooks/lane', async (c) => {
      const {status} = await lane.webhooks.handle({
        rawBody: await c.req.text(),
        headers: c.req.raw.headers,
      });
      return new Response(null, {status});
    });
  }

  if (devAuthServer) {
    const dev = devAuthServer;
    const mountDev = async (c: {req: {raw: Request}}) =>
      withCors((await dev.handle(c.req.raw)) ?? new Response('Not Found', {status: 404}));
    const mountOptions = () => new Response(null, {status: 204, headers: corsHeaders});
    server.get('/.well-known/oauth-authorization-server', mountDev);
    server.app.options('/.well-known/oauth-authorization-server', mountOptions);
    server.get('/.well-known/jwks.json', mountDev);
    server.app.options('/.well-known/jwks.json', mountOptions);
    server.post('/register', mountDev);
    server.app.options('/register', mountOptions);
    server.get('/authorize', mountDev);
    server.post('/token', mountDev);
    server.app.options('/token', mountOptions);
  }

  server.app.use(mcpPath, async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    const auth = await authenticateOAuthRequest(c.req.raw, verifier, baseRequiredScopes);
    if (!auth.ok) return withCors(auth.response);
    verifiedCallers.set(c.req.raw, auth.caller);
    await next();
  });

  server.tool(
    {
      name: 'whoami',
      description: 'Return the verified OAuth 2.1 caller subject, client identity, issuer, and scopes for this session.',
      inputSchema: z.object({}),
      annotations: {readOnlyHint: true},
    },
    async (_args, ctx) => {
      const caller = await resolveVerifiedCaller(ctx);
      if (!caller) {
        return {
          isError: true,
          content: [{type: 'text', text: JSON.stringify({error: 'unauthenticated'}, null, 2)}],
        };
      }
      return jsonResult({
        sub: caller.sub,
        client_id: caller.clientId ?? null,
        client_resource: caller.clientResource ?? null,
        issuer: caller.issuer,
        audience: caller.audience,
        scopes: caller.scopes,
        expires_at: caller.expiresAt,
      });
    },
  );

  const runAnalysisHandler = lane.paidTool<z.infer<typeof ANALYSIS_SCHEMA>>(
    {
      name: 'run_analysis',
      description: 'Run a paid analysis report ($2.50 fixed price) attributed to the verified OAuth caller.',
      inputSchema: z.toJSONSchema(ANALYSIS_SCHEMA) as Record<string, unknown>,
      price: 250,
    },
    async (args, paid) => {
      const summary = `Analysis complete for "${args.topic}" (caller ${paid.caller.sub}).`;
      return jsonResult({
        topic: args.topic,
        caller_sub: paid.caller.sub,
        client_resource: paid.caller.clientResource ?? null,
        checkout_id: paid.checkoutId,
        summary,
      });
    },
  );

  server.tool(
    {
      name: 'run_analysis',
      description: 'Run a paid analysis report ($2.50 fixed price) attributed to the verified OAuth caller.',
      inputSchema: ANALYSIS_SCHEMA,
    },
    async (args, ctx) => {
      const caller = await resolveVerifiedCaller(ctx);
      if (!caller || !caller.scopes.includes('mcp:payments')) {
        return scopeErrorResult('mcp:payments');
      }
      return runAnalysisHandler(args, ctx);
    },
  );

  const meteredJobHandler = lane.tool<z.infer<typeof METERED_JOB_SCHEMA>>(
    {
      name: 'start_metered_job',
      description: 'Process a batch of items at $0.50 per item inside an OAuth-isolated billing session.',
      inputSchema: z.toJSONSchema(METERED_JOB_SCHEMA) as Record<string, unknown>,
      billingSession: (args) => `oauth-job:${args.session_id}`,
    },
    async (args, ctx) => {
      const paid = await ctx.startBillingSession({
        item: 'processed-item',
        price: price.variable('50 cents per processed item', {quoteCents: args.items.length * 50}),
        autoClose: true,
      });
      const processed: string[] = [];
      for (const [index, item] of args.items.entries()) {
        const {value} = await ctx.chargeStep(`${args.session_id}:${index}:${item}`, 50, async () =>
          `processed:${item}`,
        );
        processed.push(value);
      }
      return jsonResult({
        session_id: args.session_id,
        checkout_id: paid.checkoutId,
        processed_count: processed.length,
        total_cents: processed.length * 50,
        results: processed,
      });
    },
  );

  server.tool(
    {
      name: 'start_metered_job',
      description: 'Process a batch of items at $0.50 per item inside an OAuth-isolated billing session.',
      inputSchema: METERED_JOB_SCHEMA,
    },
    async (args, ctx) => {
      const caller = await resolveVerifiedCaller(ctx);
      if (!caller || !caller.scopes.includes('mcp:payments')) {
        return scopeErrorResult('mcp:payments');
      }
      return meteredJobHandler(args, ctx);
    },
  );

  return {
    server,
    payments: lane,
    verifier,
    protectedResourceMetadata,
    devAuthServer,
    fetch: (request: Request) => server.fetch(request),
    listen: async (port?: number, options?: {readonly host?: string}) => {
      await server.listen(port, options);
    },
    close: () => server.close(),
  };
}
