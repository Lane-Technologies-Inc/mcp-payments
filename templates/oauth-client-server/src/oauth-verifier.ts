/**
 * @file OAuth 2.1 JWT bearer token verifier (`createOAuthTokenVerifier`) and fail-closed HTTP request gate
 * (`authenticateOAuthRequest`) built on `jose` for MCP resource servers.
 */

import {createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload} from 'jose';
import {
  canonicalResourceUri,
  clientResourceFromClaim,
  formatWwwAuthenticateBearer,
  parseScopeList,
  protectedResourceMetadataUrl,
  type VerifiedOAuthCaller,
} from './oauth-types.js';

/** Asymmetric JWT signing algorithms accepted for OAuth 2.1 access tokens. */
export const ALLOWED_OAUTH_JWT_ALGS = ['ES256', 'RS256', 'EdDSA'] as const;

/** Configuration for `createOAuthTokenVerifier`. */
export type OAuthVerifierConfig = {
  readonly issuer: string;
  readonly resource: URL;
  readonly jwksUri?: URL;
  readonly jwks?: JSONWebKeySet;
  readonly requiredScopes?: readonly string[];
  readonly clockToleranceSeconds?: number;
  readonly fetchImpl?: typeof fetch;
};

/** Verifier returned by `createOAuthTokenVerifier`. */
export type OAuthTokenVerifier = {
  readonly issuer: string;
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  readonly requiredScopes: readonly string[];
  verifyBearerToken(token: string): Promise<VerifiedOAuthCaller>;
};

/** Typed verification failure carrying the RFC 6750 status code and error code. */
export class OAuthVerificationError extends Error {
  readonly status: 401 | 403;
  readonly errorCode: 'invalid_token' | 'insufficient_scope';
  readonly requiredScope?: string;

  constructor(
    status: 401 | 403,
    errorCode: 'invalid_token' | 'insufficient_scope',
    message: string,
    requiredScope?: string,
  ) {
    super(message);
    this.name = 'OAuthVerificationError';
    this.status = status;
    this.errorCode = errorCode;
    this.requiredScope = requiredScope;
  }
}

type JwksResolver = ReturnType<typeof createLocalJWKSet> | ReturnType<typeof createRemoteJWKSet>;

function createFetchBackedJwksResolver(jwksUri: URL, fetchImpl: typeof fetch): JwksResolver {
  let cached: {readonly jwks: JSONWebKeySet; readonly expiresAt: number} | null = null;
  const resolveLocal = async (): Promise<ReturnType<typeof createLocalJWKSet>> => {
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return createLocalJWKSet(cached.jwks);
    }
    const res = await fetchImpl(jwksUri.href, {
      method: 'GET',
      headers: {accept: 'application/json'},
    });
    if (!res.ok) {
      throw new OAuthVerificationError(401, 'invalid_token', `JWKS endpoint returned HTTP ${res.status}`);
    }
    const body = (await res.json()) as JSONWebKeySet;
    if (!body || !Array.isArray(body.keys)) {
      throw new OAuthVerificationError(401, 'invalid_token', 'JWKS document is missing keys array');
    }
    cached = {jwks: body, expiresAt: now + 60_000};
    return createLocalJWKSet(body);
  };

  return (async (protectedHeader, token) => {
    const local = await resolveLocal();
    try {
      return await local(protectedHeader, token);
    } catch (firstErr) {
      cached = null;
      try {
        const refreshed = await resolveLocal();
        return await refreshed(protectedHeader, token);
      } catch (retryErr) {
        throw retryErr ?? firstErr;
      }
    }
  }) as JwksResolver;
}

function normalizeAudience(aud: JWTPayload['aud']): readonly string[] {
  if (typeof aud === 'string' && aud.trim()) return [aud.trim()];
  if (Array.isArray(aud)) {
    return aud.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  }
  return [];
}

/**
 * Builds an OAuth 2.1 JWT verifier that enforces asymmetric signature verification, issuer match, RFC 8707 audience
 * match against `resource`, expiry, and non-empty `sub` before returning a `VerifiedOAuthCaller`.
 */
export function createOAuthTokenVerifier(config: OAuthVerifierConfig): OAuthTokenVerifier {
  const issuer = config.issuer.replace(/\/+$/, '');
  const resource = canonicalResourceUri(config.resource);
  const resourceMetadataUrl = protectedResourceMetadataUrl(config.resource);
  const requiredScopes = [...new Set(config.requiredScopes ?? [])];
  const clockTolerance = config.clockToleranceSeconds ?? 5;

  if (!config.jwks && !config.jwksUri) {
    throw new TypeError('createOAuthTokenVerifier requires either `jwks` or `jwksUri`');
  }

  const keySet: JwksResolver = config.jwks
    ? createLocalJWKSet(config.jwks)
    : config.fetchImpl
      ? createFetchBackedJwksResolver(config.jwksUri!, config.fetchImpl)
      : createRemoteJWKSet(config.jwksUri!);

  return {
    issuer,
    resource,
    resourceMetadataUrl,
    requiredScopes,
    async verifyBearerToken(token: string): Promise<VerifiedOAuthCaller> {
      const trimmed = token.trim();
      if (!trimmed) {
        throw new OAuthVerificationError(401, 'invalid_token', 'Bearer token is empty');
      }
      let payload: JWTPayload;
      try {
        const verified = await jwtVerify(trimmed, keySet, {
          issuer,
          audience: resource,
          algorithms: [...ALLOWED_OAUTH_JWT_ALGS],
          clockTolerance,
        });
        payload = verified.payload;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Invalid bearer token';
        throw new OAuthVerificationError(401, 'invalid_token', message);
      }

      const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
      if (!sub) {
        throw new OAuthVerificationError(401, 'invalid_token', 'Access token is missing a non-empty sub claim');
      }
      if (typeof payload.exp !== 'number') {
        throw new OAuthVerificationError(401, 'invalid_token', 'Access token is missing an exp claim');
      }

      const rawClientId =
        typeof payload.client_id === 'string'
          ? payload.client_id.trim()
          : typeof payload.azp === 'string'
            ? payload.azp.trim()
            : undefined;
      const scopes = parseScopeList(payload.scope ?? payload.scp);
      const clientResource = clientResourceFromClaim(rawClientId);

      return {
        sub,
        ...(clientResource ? {clientResource} : {}),
        ...(rawClientId ? {clientId: rawClientId} : {}),
        scopes,
        issuer,
        audience: normalizeAudience(payload.aud),
        expiresAt: payload.exp,
      };
    },
  };
}

/** Extracts the raw bearer token from an HTTP `Authorization` header, or `null` if absent. */
export function extractBearerToken(req: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
  return match?.[1] ?? null;
}

/** Result of `authenticateOAuthRequest`: either a verified caller or a ready-to-return RFC 9728 HTTP response. */
export type OAuthAuthResult =
  | {readonly ok: true; readonly caller: VerifiedOAuthCaller}
  | {readonly ok: false; readonly response: Response};

/**
 * Verifies the `Authorization: Bearer` JWT on `req` and enforces `requiredScopes` (defaulting to the verifier's
 * configured scopes). Fails closed with RFC 9728 `401` / `403` `WWW-Authenticate` responses.
 */
export async function authenticateOAuthRequest(
  req: Request,
  verifier: OAuthTokenVerifier,
  requiredScopes?: readonly string[],
): Promise<OAuthAuthResult> {
  const scopesNeeded = requiredScopes ?? verifier.requiredScopes;
  const scopeHeader = scopesNeeded.length > 0 ? scopesNeeded.join(' ') : undefined;
  const token = extractBearerToken(req);
  if (!token) {
    return {
      ok: false,
      response: Response.json(
        {error: 'unauthorized', error_description: 'Missing Authorization: Bearer token'},
        {
          status: 401,
          headers: {
            'www-authenticate': formatWwwAuthenticateBearer({
              realm: 'mcp',
              resourceMetadata: verifier.resourceMetadataUrl,
              scope: scopeHeader,
            }),
            'access-control-expose-headers': 'WWW-Authenticate',
            'cache-control': 'no-store',
          },
        },
      ),
    };
  }

  try {
    const caller = await verifier.verifyBearerToken(token);
    const missing = scopesNeeded.filter((s) => !caller.scopes.includes(s));
    if (missing.length > 0) {
      throw new OAuthVerificationError(
        403,
        'insufficient_scope',
        `Access token is missing required scope(s): ${missing.join(' ')}`,
        scopesNeeded.join(' '),
      );
    }
    return {ok: true, caller};
  } catch (err) {
    const failure =
      err instanceof OAuthVerificationError
        ? err
        : new OAuthVerificationError(401, 'invalid_token', err instanceof Error ? err.message : 'Invalid token');
    return {
      ok: false,
      response: Response.json(
        {error: failure.errorCode, error_description: failure.message},
        {
          status: failure.status,
          headers: {
            'www-authenticate': formatWwwAuthenticateBearer({
              realm: 'mcp',
              resourceMetadata: verifier.resourceMetadataUrl,
              scope: failure.requiredScope ?? scopeHeader,
              error: failure.errorCode,
              errorDescription: failure.message,
            }),
            'access-control-expose-headers': 'WWW-Authenticate',
            'cache-control': 'no-store',
          },
        },
      ),
    };
  }
}
