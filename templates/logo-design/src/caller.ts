/**
 * @file The caller of one MCP request. Put your real authentication in `callerFromVerifiedToken`. Until you set it,
 * the server runs `sandboxOnlyDemoCaller`, which starts only with a sandbox key (`mcps_test_`) and needs no token: each
 * MCP session is its own demo buyer.
 */

import {createHash, randomUUID, timingSafeEqual} from 'node:crypto';

/** The caller that `@getonlane/mcp-payments` binds to a request: the user and optional calling agent resource URL. */
export type VerifiedCaller = {sub: string; clientResource?: string};

/** Answers the caller that a bearer token names, or `null` for a token that is not valid. */
export type VerifyToken = (token: string) => Promise<VerifiedCaller | null>;

/**
 * Your real authentication. Set it before you go live, for example `= async (token) => ...`. It verifies `token` with
 * your authorization server and answers the caller from its verified claims, or `null` for a token that is not valid.
 * Check the signature, the issuer, the audience (your `RESOURCE`) and the expiry first. `sub` is the user that the
 * token names: Lane gives each `sub` its own carts and checkouts. Optional `clientResource` is the canonical HTTPS
 * resource URL (or CIMD URL) of the calling agent. Never answer the raw token as `sub` or `clientResource`. While it
 * is `null`, the server runs `sandboxOnlyDemoCaller`, and a live key does not start.
 */
export const callerFromVerifiedToken: VerifyToken | null = null;

/** What the demo needs: the Lane client secret, which tells sandbox from live, and the optional `DEMO_TOKEN` value. */
export type DemoAuthConfig = {readonly clientSecret: string; readonly demoToken?: string};

/** The HTTP request of one MCP call, and its MCP session id when the transport has one. */
export type CallerRequest = {readonly request: Request; readonly sessionId?: string | undefined};

/** Answers the caller of one MCP call, or `null` when the call has no valid caller. */
export type Authenticate = (call: CallerRequest) => Promise<VerifiedCaller | null>;

const SESSION_HEADER = 'mcp-session-id';
const SESSION_ID = /^[A-Za-z0-9._-]{16,128}$/;
const DEMO_BUYER: VerifiedCaller = {sub: 'demo:buyer'};
const DEMO_GUEST: VerifiedCaller = {sub: 'demo:guest'};

const digest = (value: string) => createHash('sha256').update(value).digest();
const bearerOf = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];

function assertSandboxKey(clientSecret: string): void {
  if (!clientSecret.startsWith('mcps_test_')) {
    throw new Error(
      'The demo caller is sandbox-only, and LANE_CLIENT_SECRET is not a sandbox key (mcps_test_...). Before you go live, set callerFromVerifiedToken in src/caller.ts to verify tokens with your authorization server, and remove DEMO_TOKEN.',
    );
  }
}

/**
 * DEMO ONLY, SANDBOX ONLY: not authentication. Each MCP session is its own buyer, `demo:<session id>`. A call with no
 * session is the shared buyer `demo:guest`. When `DEMO_TOKEN` is set, a call with `Authorization: Bearer <DEMO_TOKEN>`
 * is the stable buyer `demo:buyer` in every session, and a call with any other bearer token has no caller. It throws
 * at startup unless LANE_CLIENT_SECRET is a sandbox key (`mcps_test_`). Before you go live, set
 * `callerFromVerifiedToken` to verify tokens from your authorization server, and remove DEMO_TOKEN.
 */
export function sandboxOnlyDemoCaller(config: DemoAuthConfig): Authenticate {
  assertSandboxKey(config.clientSecret);
  if (config.demoToken !== undefined && config.demoToken.length < 16) {
    throw new Error('DEMO_TOKEN is optional. When you set it, use a random value of at least 16 characters, for example `openssl rand -hex 16`.');
  }
  const expected = config.demoToken === undefined ? null : digest(config.demoToken);
  return async ({request, sessionId}) => {
    const token = bearerOf(request);
    if (token && expected) return timingSafeEqual(digest(token), expected) ? DEMO_BUYER : null;
    const session = sessionId ?? request.headers.get(SESSION_HEADER) ?? undefined;
    if (session === undefined) return DEMO_GUEST;
    return SESSION_ID.test(session) ? {sub: `demo:${session}`} : null;
  };
}

/**
 * Answers the authenticator of each MCP call: `verify` on its bearer token when `verify` is set, else the sandbox-only
 * demo. Throws at startup when DEMO_TOKEN is set with a key that is not a sandbox key, or when neither `verify` nor a
 * sandbox key is set.
 */
export function requestAuthenticator(config: DemoAuthConfig, verify: VerifyToken | null = callerFromVerifiedToken): Authenticate {
  if (config.demoToken) assertSandboxKey(config.clientSecret);
  if (!verify) return sandboxOnlyDemoCaller(config);
  return async ({request}) => {
    const token = bearerOf(request);
    return token ? verify(token) : null;
  };
}

/**
 * Answers the request and MCP session of a tool call context: `ctx.request.raw` of `mcp-use` 2.x, or `ctx.http.req`
 * and `ctx.sessionId` of the official MCP TypeScript SDK. Answers `null` for a context without an HTTP request.
 */
export function callerRequestOf(ctx: unknown): CallerRequest | null {
  const c = ctx as {request?: {raw?: Request}; req?: {raw?: Request}; http?: {req?: Request}; sessionId?: unknown} | null | undefined;
  const request = c?.request?.raw ?? c?.req?.raw ?? c?.http?.req;
  if (!request) return null;
  return typeof c?.sessionId === 'string' && c.sessionId !== '' ? {request, sessionId: c.sessionId} : {request};
}

/** Answers the `resolveCaller` of `createLanePayments`: the caller of a tool call context through `authenticate`. */
export const callerResolver =
  (authenticate: Authenticate) =>
  async (ctx: unknown): Promise<VerifiedCaller | null> => {
    const call = callerRequestOf(ctx);
    return call ? authenticate(call) : null;
  };

type SessionContext = {req: {raw: Request}; header(name: string, value: string): void};

const isInitialize = async (request: Request) =>
  request
    .clone()
    .json()
    .then(
      (body: unknown) => [body].flat().some((m) => (m as {method?: unknown} | null)?.method === 'initialize'),
      () => false,
    );

/**
 * DEMO ONLY, SANDBOX ONLY: HTTP middleware for `server.use(...)`. `mcp-use` 2.x serves MCP without sessions, so this
 * gives each client that initializes without one a random `Mcp-Session-Id`. A 2025-era client sends it on every later
 * request, and `sandboxOnlyDemoCaller` makes that session its own buyer. It does nothing when `verify` is set.
 */
export function demoSessions(verify: VerifyToken | null = callerFromVerifiedToken) {
  return async (c: SessionContext, next: () => Promise<void>): Promise<void> => {
    const raw = c.req.raw;
    const issue = !verify && raw.method === 'POST' && !raw.headers.has(SESSION_HEADER) && (await isInitialize(raw));
    await next();
    if (issue) c.header(SESSION_HEADER, randomUUID());
  };
}
