/**
 * @file Self-contained OAuth 2.1 Authorization Server for local development and tests: RFC 8414 metadata, public ES256
 * JWKS, RFC 7591 Dynamic Client Registration, Authorization Code + PKCE S256 with RFC 8707 `resource` binding,
 * single-use refresh token rotation, and `client_credentials`.
 */

import {exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet, type JWK} from 'jose';
import {
  canonicalResourceUri,
  isAllowedOAuthUrl,
  parseScopeList,
  randomUrlToken,
  safeEqual,
  verifyPkceS256,
  type AuthorizationServerMetadata,
} from './oauth-types.js';

/** Pre-registered client entry accepted by `createDevOAuthServer`. */
export type DevOAuthClientSeed = {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUris?: readonly string[];
  readonly tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'client_secret_post';
  readonly allowedScopes?: readonly string[];
};

/** Options for `createDevOAuthServer`. */
export type DevOAuthServerOptions = {
  readonly issuer: string;
  readonly allowedResources?: readonly string[];
  readonly supportedScopes?: readonly string[];
  readonly defaultSubject?: string;
  readonly accessTokenTtlSeconds?: number;
  readonly refreshTokenTtlSeconds?: number;
  readonly clients?: readonly DevOAuthClientSeed[];
  readonly now?: () => number;
};

/** Running in-memory OAuth 2.1 Authorization Server handle. */
export type DevOAuthServer = {
  readonly issuer: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly jwks: JSONWebKeySet;
  handle(req: Request): Promise<Response | null>;
  registerClient(seed: DevOAuthClientSeed): void;
};

type StoredClient = {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUris: readonly string[];
  readonly tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
  readonly allowedScopes: readonly string[];
};

type AuthCodeRecord = {
  readonly code: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly resource: string;
  readonly scope: string;
  readonly sub: string;
  readonly expiresAtMs: number;
};

type RefreshTokenRecord = {
  readonly token: string;
  readonly clientId: string;
  readonly resource: string;
  readonly scope: string;
  readonly sub: string;
  readonly expiresAtMs: number;
};

function oauthError(status: number, error: string, description: string): Response {
  return Response.json(
    {error, error_description: description},
    {status, headers: {'cache-control': 'no-store'}},
  );
}

function parseBasicCredentials(header: string | null): {readonly clientId: string; readonly clientSecret: string} | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon <= 0) return null;
  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, colon)),
      clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
    };
  } catch (err) {
    if (!(err instanceof URIError)) throw err;
    return null;
  }
}

function isAllowedRedirectUri(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const u = new URL(raw);
  return isAllowedOAuthUrl(u) && !u.hash;
}

/**
 * Builds an in-memory ES256 OAuth 2.1 Authorization Server suitable for local development and deterministic zero-network
 * tests. Do not enable this server in internet-facing production deployments; point `OAUTH_ISSUER` at your IdP instead.
 */
export async function createDevOAuthServer(opts: DevOAuthServerOptions): Promise<DevOAuthServer> {
  const issuerUrl = new URL(opts.issuer);
  if (!isAllowedOAuthUrl(issuerUrl)) {
    throw new TypeError(`Dev OAuth issuer must use https or localhost http: ${opts.issuer}`);
  }
  const issuer = issuerUrl.href.replace(/\/+$/, '');
  const issuerPath = issuerUrl.pathname.replace(/\/+$/, '');
  const nowMs = opts.now ?? (() => Date.now());
  const accessTtl = opts.accessTokenTtlSeconds ?? 300;
  const refreshTtl = opts.refreshTokenTtlSeconds ?? 3600;
  const defaultSubject = opts.defaultSubject ?? 'usr_demo_player';
  const supportedScopes = [...new Set(opts.supportedScopes ?? ['mcp:tools', 'mcp:payments'])];
  const allowedResources = new Set((opts.allowedResources ?? []).map((r) => canonicalResourceUri(r)));

  const {privateKey, publicKey} = await generateKeyPair('ES256', {extractable: true});
  const kid = `dev-oauth-${randomUrlToken(6)}`;
  const publicJwk: JWK = {...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig'};
  const jwks: JSONWebKeySet = {keys: [publicJwk]};

  const endpointPath = (suffix: string) => `${issuerPath}${suffix}`;
  const metadata: AuthorizationServerMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    scopes_supported: supportedScopes,
  };

  const clients = new Map<string, StoredClient>();
  const authCodes = new Map<string, AuthCodeRecord>();
  const refreshTokens = new Map<string, RefreshTokenRecord>();

  const registerClient = (seed: DevOAuthClientSeed) => {
    const clientId = seed.clientId.trim();
    if (!clientId) throw new TypeError('OAuth clientId must be non-empty');
    const redirectUris = (seed.redirectUris ?? []).filter(isAllowedRedirectUri);
    clients.set(clientId, {
      clientId,
      ...(seed.clientSecret ? {clientSecret: seed.clientSecret} : {}),
      redirectUris,
      tokenEndpointAuthMethod:
        seed.tokenEndpointAuthMethod ?? (seed.clientSecret ? 'client_secret_basic' : 'none'),
      allowedScopes: seed.allowedScopes ? [...seed.allowedScopes] : supportedScopes,
    });
  };

  for (const seed of opts.clients ?? []) {
    registerClient(seed);
  }

  async function issueTokens(params: {
    readonly sub: string;
    readonly clientId: string;
    readonly resource: string;
    readonly scope: string;
    readonly includeRefresh: boolean;
  }): Promise<Response> {
    const issuedAtSec = Math.floor(nowMs() / 1000);
    const expiresAtSec = issuedAtSec + accessTtl;
    const accessToken = await new SignJWT({
      scope: params.scope,
      client_id: params.clientId,
    })
      .setProtectedHeader({alg: 'ES256', typ: 'at+jwt', kid})
      .setIssuer(issuer)
      .setSubject(params.sub)
      .setAudience(params.resource)
      .setJti(`at_${randomUrlToken(12)}`)
      .setIssuedAt(issuedAtSec)
      .setExpirationTime(expiresAtSec)
      .sign(privateKey);

    let refreshToken: string | undefined;
    if (params.includeRefresh) {
      refreshToken = `rt_${randomUrlToken(24)}`;
      refreshTokens.set(refreshToken, {
        token: refreshToken,
        clientId: params.clientId,
        resource: params.resource,
        scope: params.scope,
        sub: params.sub,
        expiresAtMs: nowMs() + refreshTtl * 1000,
      });
    }

    return Response.json(
      {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: accessTtl,
        scope: params.scope,
        ...(refreshToken ? {refresh_token: refreshToken} : {}),
      },
      {status: 200, headers: {'cache-control': 'no-store', pragma: 'no-cache'}},
    );
  }

  function resolveEffectiveResource(raw: string | null): string | null {
    if (!raw) {
      if (allowedResources.size === 1) return [...allowedResources][0]!;
      return null;
    }
    if (!URL.canParse(raw)) return null;
    const parsed = new URL(raw);
    if (!isAllowedOAuthUrl(parsed)) return null;
    const normalized = canonicalResourceUri(parsed);
    if (allowedResources.size > 0 && !allowedResources.has(normalized)) {
      return null;
    }
    return normalized;
  }

  function resolveScopes(requested: string | null, allowed: readonly string[]): string {
    const list = requested ? parseScopeList(requested) : allowed;
    const granted = list.filter((s) => allowed.includes(s));
    return granted.join(' ');
  }

  function authenticateClient(
    req: Request,
    form: URLSearchParams,
  ): {readonly ok: true; readonly client: StoredClient} | {readonly ok: false; readonly response: Response} {
    const basic = parseBasicCredentials(req.headers.get('authorization'));
    const bodyClientId = form.get('client_id')?.trim();
    const bodyClientSecret = form.get('client_secret') ?? undefined;
    const clientId = basic?.clientId ?? bodyClientId;
    const clientSecret = basic?.clientSecret ?? bodyClientSecret;
    if (!clientId) {
      return {ok: false, response: oauthError(401, 'invalid_client', 'Missing client_id')};
    }

    const existing = clients.get(clientId);
    if (!existing) {
      if (clientId.startsWith('https://')) {
        return {
          ok: true,
          client: {
            clientId,
            redirectUris: [],
            tokenEndpointAuthMethod: 'none',
            allowedScopes: supportedScopes,
          },
        };
      }
      return {ok: false, response: oauthError(401, 'invalid_client', 'Unknown client_id')};
    }

    if (existing.tokenEndpointAuthMethod !== 'none') {
      if (!clientSecret || !existing.clientSecret || !safeEqual(clientSecret, existing.clientSecret)) {
        return {ok: false, response: oauthError(401, 'invalid_client', 'Invalid client_secret')};
      }
    }
    return {ok: true, client: existing};
  }

  async function handleRegister(req: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'invalid JSON';
      return oauthError(400, 'invalid_client_metadata', `Request body must be valid JSON: ${detail}`);
    }
    const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris = rawUris.filter((u): u is string => typeof u === 'string' && isAllowedRedirectUri(u));
    const authMethod =
      body.token_endpoint_auth_method === 'client_secret_basic' ||
      body.token_endpoint_auth_method === 'client_secret_post'
        ? body.token_endpoint_auth_method
        : 'none';
    const grantTypes = Array.isArray(body.grant_types)
      ? body.grant_types.filter((g): g is string => typeof g === 'string')
      : ['authorization_code', 'refresh_token'];
    if (grantTypes.includes('authorization_code') && redirectUris.length === 0) {
      return oauthError(
        400,
        'invalid_redirect_uri',
        'authorization_code clients must provide at least one valid https or localhost redirect_uri',
      );
    }

    const clientId = `dcr_${randomUrlToken(12)}`;
    const clientSecret = authMethod === 'none' ? undefined : `dcs_${randomUrlToken(24)}`;
    registerClient({
      clientId,
      ...(clientSecret ? {clientSecret} : {}),
      redirectUris,
      tokenEndpointAuthMethod: authMethod,
      allowedScopes: supportedScopes,
    });

    return Response.json(
      {
        client_id: clientId,
        ...(clientSecret ? {client_secret: clientSecret} : {}),
        client_id_issued_at: Math.floor(nowMs() / 1000),
        redirect_uris: redirectUris,
        grant_types: grantTypes,
        response_types: grantTypes.includes('authorization_code') ? ['code'] : [],
        token_endpoint_auth_method: authMethod,
      },
      {status: 201, headers: {'cache-control': 'no-store'}},
    );
  }

  function handleAuthorize(req: Request): Response {
    const url = new URL(req.url);
    const responseType = url.searchParams.get('response_type');
    const clientId = url.searchParams.get('client_id')?.trim();
    const redirectUri = url.searchParams.get('redirect_uri')?.trim();
    const codeChallenge = url.searchParams.get('code_challenge')?.trim();
    const codeChallengeMethod = url.searchParams.get('code_challenge_method')?.trim();
    const state = url.searchParams.get('state') ?? undefined;
    const requestedScope = url.searchParams.get('scope');
    const rawResource = url.searchParams.get('resource');
    const requestedSub = url.searchParams.get('login_hint')?.trim() || defaultSubject;

    if (responseType !== 'code') {
      return oauthError(400, 'unsupported_response_type', 'Only response_type=code is supported');
    }
    if (!clientId || !redirectUri || !isAllowedRedirectUri(redirectUri)) {
      return oauthError(400, 'invalid_request', 'Valid client_id and redirect_uri are required');
    }
    const existing = clients.get(clientId);
    if (existing) {
      if (existing.redirectUris.length > 0 && !existing.redirectUris.includes(redirectUri)) {
        return oauthError(400, 'invalid_request', 'redirect_uri is not registered for this client_id');
      }
    } else if (!clientId.startsWith('https://')) {
      return oauthError(400, 'invalid_client', 'Unknown client_id (register via POST /register or use an HTTPS CIMD URL)');
    }
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      return oauthError(400, 'invalid_request', 'PKCE S256 (code_challenge + code_challenge_method=S256) is required');
    }
    const resource = resolveEffectiveResource(rawResource);
    if (!resource) {
      return oauthError(400, 'invalid_target', 'Missing or disallowed RFC 8707 resource parameter');
    }
    const scope = resolveScopes(requestedScope, existing?.allowedScopes ?? supportedScopes);
    const code = `ac_${randomUrlToken(20)}`;
    authCodes.set(code, {
      code,
      clientId,
      redirectUri,
      codeChallenge,
      resource,
      scope,
      sub: requestedSub,
      expiresAtMs: nowMs() + 120_000,
    });

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    return new Response(null, {
      status: 302,
      headers: {
        location: target.href,
        'cache-control': 'no-store',
      },
    });
  }

  async function handleToken(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    const grantType = form.get('grant_type');
    const auth = authenticateClient(req, form);
    if (!auth.ok) return auth.response;

    if (grantType === 'authorization_code') {
      const code = form.get('code')?.trim() ?? '';
      const redirectUri = form.get('redirect_uri')?.trim() ?? '';
      const codeVerifier = form.get('code_verifier')?.trim() ?? '';
      const rawResource = form.get('resource');
      const record = authCodes.get(code);
      authCodes.delete(code);
      if (!record || record.expiresAtMs <= nowMs()) {
        return oauthError(400, 'invalid_grant', 'Authorization code is missing, expired, or already used');
      }
      if (record.clientId !== auth.client.clientId || record.redirectUri !== redirectUri) {
        return oauthError(400, 'invalid_grant', 'client_id or redirect_uri does not match authorization code');
      }
      if (!verifyPkceS256(codeVerifier, record.codeChallenge)) {
        return oauthError(400, 'invalid_grant', 'PKCE code_verifier does not match code_challenge');
      }
      if (rawResource && canonicalResourceUri(rawResource) !== record.resource) {
        return oauthError(400, 'invalid_target', 'Token resource does not match authorized resource');
      }
      return issueTokens({
        sub: record.sub,
        clientId: record.clientId,
        resource: record.resource,
        scope: record.scope,
        includeRefresh: true,
      });
    }

    if (grantType === 'refresh_token') {
      const token = form.get('refresh_token')?.trim() ?? '';
      const record = refreshTokens.get(token);
      refreshTokens.delete(token);
      if (!record || record.expiresAtMs <= nowMs()) {
        return oauthError(400, 'invalid_grant', 'Refresh token is invalid or expired');
      }
      if (record.clientId !== auth.client.clientId) {
        return oauthError(400, 'invalid_grant', 'Refresh token does not belong to this client');
      }
      const rawResource = form.get('resource');
      if (rawResource && canonicalResourceUri(rawResource) !== record.resource) {
        return oauthError(400, 'invalid_target', 'Requested resource differs from refresh token resource');
      }
      const requestedScope = form.get('scope');
      const allowedFromGrant = parseScopeList(record.scope);
      const scope = requestedScope
        ? parseScopeList(requestedScope)
            .filter((s) => allowedFromGrant.includes(s))
            .join(' ')
        : record.scope;
      return issueTokens({
        sub: record.sub,
        clientId: record.clientId,
        resource: record.resource,
        scope,
        includeRefresh: true,
      });
    }

    if (grantType === 'client_credentials') {
      if (auth.client.tokenEndpointAuthMethod === 'none') {
        return oauthError(401, 'unauthorized_client', 'client_credentials requires a confidential client');
      }
      const resource = resolveEffectiveResource(form.get('resource'));
      if (!resource) {
        return oauthError(400, 'invalid_target', 'Missing or disallowed RFC 8707 resource parameter');
      }
      const scope = resolveScopes(form.get('scope'), auth.client.allowedScopes);
      return issueTokens({
        sub: auth.client.clientId,
        clientId: auth.client.clientId,
        resource,
        scope,
        includeRefresh: false,
      });
    }

    return oauthError(400, 'unsupported_grant_type', `Unsupported grant_type: ${grantType ?? ''}`);
  }

  return {
    issuer,
    metadata,
    jwks,
    registerClient,
    async handle(req: Request): Promise<Response | null> {
      const path = new URL(req.url).pathname;
      if (
        req.method === 'GET' &&
        (path === '/.well-known/oauth-authorization-server' ||
          (issuerPath && path === `/.well-known/oauth-authorization-server${issuerPath}`) ||
          path === endpointPath('/.well-known/oauth-authorization-server'))
      ) {
        return Response.json(metadata, {headers: {'cache-control': 'no-store'}});
      }
      if (req.method === 'GET' && path === endpointPath('/.well-known/jwks.json')) {
        return Response.json(jwks, {headers: {'cache-control': 'no-store'}});
      }
      if (req.method === 'POST' && path === endpointPath('/register')) {
        return handleRegister(req);
      }
      if (req.method === 'GET' && path === endpointPath('/authorize')) {
        return handleAuthorize(req);
      }
      if (req.method === 'POST' && path === endpointPath('/token')) {
        return handleToken(req);
      }
      return null;
    },
  };
}
