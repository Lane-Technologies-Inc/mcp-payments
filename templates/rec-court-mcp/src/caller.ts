/**
 * @file Caller authentication for one MCP request. Implement `callerFromVerifiedToken` before deploying: until then,
 * every request with a bearer token fails closed.
 */

import type {CallerIdentity} from '@getonlane/mcp-payments';

/** The caller that `@getonlane/mcp-payments` binds to a request: the user and optional calling agent resource URL. */
export type VerifiedCaller = CallerIdentity;

/**
 * Verifies `token` with your authorization server and answers the caller from its verified claims, or `null` for an
 * invalid token. Verify signature, issuer, audience (your `RESOURCE`), and expiry first. `sub` identifies the user
 * (Lane isolates carts and checkouts per `sub`); optional `clientResource` is the canonical HTTPS URL (or CIMD URL)
 * of the calling agent. Never return the raw bearer token as `sub` or `clientResource`.
 */
export async function callerFromVerifiedToken(_token: string): Promise<VerifiedCaller | null> {
  throw new Error(
    'callerFromVerifiedToken is not implemented: verify the bearer token with your authorization server and answer {sub, clientResource?} from its claims',
  );
}

/** Answers the authenticated caller of `req` from its bearer token, or `null` for a request without one. */
export async function authenticateRequest(req: Request): Promise<VerifiedCaller | null> {
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  return token ? callerFromVerifiedToken(token) : null;
}
