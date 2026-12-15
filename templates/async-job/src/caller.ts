/**
 * @file The caller of one MCP request. Implement `callerFromVerifiedToken` before you deploy: until then, every
 * request with a bearer token fails.
 */

/** The caller that `@getonlane/mcp-payments` binds to a request: the user and optional calling agent resource URL. */
export type VerifiedCaller = {sub: string; clientResource?: string};

/**
 * Verifies `token` with your authorization server and answers the caller from its verified claims, or `null` for a
 * token that is not valid. Check the signature, the issuer, the audience (your `RESOURCE`) and the expiry first.
 * `sub` is the user that the token names: Lane gives each `sub` its own carts and checkouts. Optional
 * `clientResource` is the canonical HTTPS resource URL (or CIMD URL) of the calling agent so you and Lane can
 * attribute calls and checkouts to that agent. Never answer the raw token as `sub` or `clientResource`.
 */
export async function callerFromVerifiedToken(_token: string): Promise<VerifiedCaller | null> {
  throw new Error(
    'callerFromVerifiedToken is not implemented: verify the bearer token with your authorization server and answer {sub, clientResource?} from its claims',
  );
}

/** Answers the caller of `req` from its bearer token, or `null` for a request without one. */
export async function authenticateRequest(req: Request): Promise<VerifiedCaller | null> {
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  return token ? callerFromVerifiedToken(token) : null;
}
