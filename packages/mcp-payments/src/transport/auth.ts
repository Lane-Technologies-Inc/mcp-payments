/**
 * @file Client-side service authentication (`ServiceAuthConfig`) and Connect header interceptor
 * (`buildAuthInterceptor`) for `channelFor`, `createLanePayments`, and `runConformance`. Supports bearer API keys,
 * custom API key headers, HTTP Basic, dynamic bearer tokens, OAuth 2.0 client credentials, HMAC-SHA256 request
 * signing, mutual TLS, and unauthenticated channels.
 */

import {createHash, createHmac} from 'node:crypto';
import {toBinary} from '@bufbuild/protobuf';
import {Code, ConnectError, type Interceptor} from '@connectrpc/connect';
import {AuthScheme} from '@getonlane/mcp-payments-proto/registry/v1';
import {assertLaneUrl} from '../lib/common.js';
import type {Provider} from './providers.js';

const AUTH_SCHEME_TYPE: Readonly<Record<AuthScheme, string>> = {
  [AuthScheme.UNSPECIFIED]: 'unspecified',
  [AuthScheme.BEARER_API_KEY]: 'bearer_api_key',
  [AuthScheme.NONE]: 'none',
  [AuthScheme.API_KEY_HEADER]: 'api_key_header',
  [AuthScheme.BASIC]: 'basic',
  [AuthScheme.OAUTH2_CLIENT_CREDENTIALS]: 'oauth2_client_credentials',
  [AuthScheme.MTLS]: 'mtls',
  [AuthScheme.HMAC_SHA256]: 'hmac_sha256',
};

/** Answers the lowercase scheme name (`bearer_api_key`, `api_key_header`, `mtls`, …) of a proto `AuthScheme`. */
export const authSchemeName = (scheme: AuthScheme): string => AUTH_SCHEME_TYPE[scheme] ?? String(scheme);

/** Default header carrying an API key when `auth_scheme` is `api_key_header`. */
export const DEFAULT_API_KEY_HEADER = 'x-api-key';
/** Default header carrying the HMAC-SHA256 signature when `auth_scheme` is `hmac_sha256`. */
export const DEFAULT_HMAC_SIGNATURE_HEADER = 'x-signature';
/** Default header carrying the Unix-second timestamp when `auth_scheme` is `hmac_sha256`. */
export const DEFAULT_HMAC_TIMESTAMP_HEADER = 'x-timestamp';
/** Default header carrying the signing key identifier when `auth_scheme` is `hmac_sha256`. */
export const DEFAULT_HMAC_KEY_ID_HEADER = 'x-key-id';

const HEADER_NAME = /^[a-zA-Z0-9-]+$/;
const OAUTH_EXPIRY_SKEW_MS = 30_000;

/**
 * Authentication method configuration for calling a processor or merchant service.
 * The variant must match the target `Provider.authScheme` (or use `bearer_token` for a provider whose scheme is
 * `bearer_api_key` or `oauth2_client_credentials`).
 */
export type ServiceAuthConfig =
  | {
      readonly type: 'bearer_api_key';
      readonly apiKey: string;
    }
  | {
      readonly type: 'api_key_header';
      readonly apiKey: string;
      readonly headerName?: string;
    }
  | {
      readonly type: 'basic';
      readonly username: string;
      readonly password: string;
    }
  | {
      readonly type: 'bearer_token';
      readonly getToken: () => string | Promise<string>;
    }
  | {
      readonly type: 'oauth2_client_credentials';
      readonly clientId: string;
      readonly clientSecret: string;
      readonly tokenUrl?: string | URL;
      readonly scopes?: readonly string[];
    }
  | {
      readonly type: 'hmac_sha256';
      readonly keyId: string;
      readonly secret: string;
      readonly headerName?: string;
      readonly timestampHeader?: string;
      readonly keyIdHeader?: string;
    }
  | {
      readonly type: 'mtls';
    }
  | {
      readonly type: 'none';
    };

/** Runtime hooks for building an authentication interceptor. */
export type AuthInterceptorOptions = {
  fetchImpl?: typeof fetch;
  now?: () => number;
};

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function resolveHeaderName(override: string | undefined, fallback: string | undefined, defaultName: string, label: string): string {
  const raw = override ?? fallback ?? defaultName;
  if (typeof raw !== 'string' || !HEADER_NAME.test(raw.trim())) {
    throw new TypeError(`${label} must be a valid HTTP header name`);
  }
  return raw.trim().toLowerCase();
}

function resolveTokenUrl(override: string | URL | undefined, fallback: string | undefined): URL {
  const candidate = override ?? fallback;
  if (candidate === undefined) {
    throw new TypeError('oauth2_client_credentials requires tokenUrl in auth or provider.auth.token_url');
  }
  const url = candidate instanceof URL ? candidate : URL.parse(candidate);
  if (!url) throw new TypeError('auth.tokenUrl is not a valid URL');
  return assertLaneUrl('auth.tokenUrl', url);
}

/** Computes the canonical `v1=<hex>` HMAC-SHA256 signature for one RPC call. */
export function signHmacPayload(secret: string, timestamp: string, methodPath: string, body: Uint8Array): string {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const payload = `${timestamp}\n${methodPath}\n${bodyHash}`;
  return `v1=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

function oauthTokenProvider(
  config: Extract<ServiceAuthConfig, {type: 'oauth2_client_credentials'}>,
  provider: Provider,
  options: AuthInterceptorOptions,
): () => Promise<string> {
  const clientId = requireNonEmpty(config.clientId, 'auth.clientId');
  const clientSecret = requireNonEmpty(config.clientSecret, 'auth.clientSecret');
  const tokenUrl = resolveTokenUrl(config.tokenUrl, provider.auth?.tokenUrl);
  const scopes = (config.scopes ?? provider.auth?.scopes ?? []).map((s, i) => requireNonEmpty(s, `auth.scopes[${i}]`));
  const fetchFn = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;

  let cached: {token: string; expiresAtMs: number} | null = null;
  let inFlight: Promise<string> | null = null;

  const fetchToken = async (): Promise<string> => {
    const body = new URLSearchParams({grant_type: 'client_credentials'});
    if (scopes.length > 0) body.set('scope', scopes.join(' '));
    const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetchFn(tokenUrl.href, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
      });
    } catch (err) {
      throw new ConnectError('OAuth2 token endpoint request failed', Code.Unauthenticated, undefined, undefined, err);
    }
    if (!res.ok) {
      throw new ConnectError(`OAuth2 token endpoint answered HTTP ${res.status}`, Code.Unauthenticated);
    }
    let parsed: {access_token?: unknown; expires_in?: unknown};
    try {
      parsed = (await res.json()) as {access_token?: unknown; expires_in?: unknown};
    } catch {
      throw new ConnectError('OAuth2 token endpoint answered invalid JSON', Code.Unauthenticated);
    }
    if (typeof parsed.access_token !== 'string' || parsed.access_token.trim() === '') {
      throw new ConnectError('OAuth2 token endpoint answered no access_token', Code.Unauthenticated);
    }
    const token = parsed.access_token.trim();
    const expiresInSec = typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0 ? parsed.expires_in : 0;
    const ttlMs = Math.max(0, expiresInSec * 1000 - OAUTH_EXPIRY_SKEW_MS);
    cached = ttlMs > 0 ? {token, expiresAtMs: now() + ttlMs} : null;
    return token;
  };

  return async () => {
    if (cached && now() < cached.expiresAtMs) return cached.token;
    if (!inFlight) {
      inFlight = fetchToken().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
}

/**
 * Validates `auth` against `provider.authScheme` and returns the Connect interceptor that attaches the required
 * authentication headers to every outbound RPC. Throws `TypeError` when `auth` is missing, malformed, or does not
 * match `provider.authScheme`, without echoing secret values.
 */
export function buildAuthInterceptor(
  provider: Provider,
  auth: ServiceAuthConfig | undefined,
  options: AuthInterceptorOptions = {},
): Interceptor {
  const scheme = provider.authScheme;
  const schemeName = AUTH_SCHEME_TYPE[scheme] ?? String(scheme);
  const now = options.now ?? Date.now;

  if (scheme === AuthScheme.NONE) {
    if (auth !== undefined && auth.type !== 'none') {
      throw new TypeError(`provider.auth_scheme is none, but auth.type is ${auth.type}`);
    }
    return (next) => (req) => next(req);
  }

  if (scheme === AuthScheme.MTLS) {
    if (auth !== undefined && auth.type !== 'mtls') {
      throw new TypeError(`provider.auth_scheme is mtls, but auth.type is ${auth.type}`);
    }
    return (next) => (req) => next(req);
  }

  if (!auth || typeof auth !== 'object') {
    throw new TypeError(`provider.auth_scheme is ${schemeName}, and auth configuration is required`);
  }

  if (auth.type === 'bearer_token') {
    if (scheme !== AuthScheme.BEARER_API_KEY && scheme !== AuthScheme.OAUTH2_CLIENT_CREDENTIALS) {
      throw new TypeError(`auth.type bearer_token is incompatible with provider.auth_scheme ${schemeName}`);
    }
    if (typeof auth.getToken !== 'function') {
      throw new TypeError('auth.getToken must be a function');
    }
    const {getToken} = auth;
    return (next) => async (req) => {
      const raw = await getToken();
      if (typeof raw !== 'string' || raw.trim() === '') {
        throw new ConnectError('bearer token provider returned an empty token', Code.Unauthenticated);
      }
      req.header.set('authorization', `Bearer ${raw.trim()}`);
      return next(req);
    };
  }

  if (auth.type !== schemeName) {
    throw new TypeError(`provider.auth_scheme is ${schemeName}, but auth.type is ${auth.type}`);
  }

  switch (auth.type) {
    case 'bearer_api_key': {
      const apiKey = requireNonEmpty(auth.apiKey, 'auth.apiKey');
      return (next) => (req) => {
        req.header.set('authorization', `Bearer ${apiKey}`);
        return next(req);
      };
    }

    case 'api_key_header': {
      const apiKey = requireNonEmpty(auth.apiKey, 'auth.apiKey');
      const headerName = resolveHeaderName(auth.headerName, provider.auth?.headerName, DEFAULT_API_KEY_HEADER, 'auth.headerName');
      return (next) => (req) => {
        req.header.set(headerName, apiKey);
        return next(req);
      };
    }

    case 'basic': {
      const username = requireNonEmpty(auth.username, 'auth.username');
      if (username.includes(':')) throw new TypeError('auth.username must not contain ":"');
      if (typeof auth.password !== 'string' || auth.password.trim() === '') {
        throw new TypeError('auth.password must be a non-empty string');
      }
      const encoded = Buffer.from(`${username}:${auth.password}`, 'utf8').toString('base64');
      return (next) => (req) => {
        req.header.set('authorization', `Basic ${encoded}`);
        return next(req);
      };
    }

    case 'oauth2_client_credentials': {
      const getToken = oauthTokenProvider(auth, provider, options);
      return (next) => async (req) => {
        const token = await getToken();
        req.header.set('authorization', `Bearer ${token}`);
        return next(req);
      };
    }

    case 'hmac_sha256': {
      const keyId = requireNonEmpty(auth.keyId, 'auth.keyId');
      const secret = requireNonEmpty(auth.secret, 'auth.secret');
      const sigHeader = resolveHeaderName(auth.headerName, provider.auth?.headerName, DEFAULT_HMAC_SIGNATURE_HEADER, 'auth.headerName');
      const tsHeader = resolveHeaderName(auth.timestampHeader, provider.auth?.timestampHeader, DEFAULT_HMAC_TIMESTAMP_HEADER, 'auth.timestampHeader');
      const keyHeader = resolveHeaderName(auth.keyIdHeader, provider.auth?.keyIdHeader, DEFAULT_HMAC_KEY_ID_HEADER, 'auth.keyIdHeader');
      return (next) => (req) => {
        if (req.stream) throw new ConnectError('hmac_sha256 authentication supports unary RPCs only', Code.InvalidArgument);
        const timestamp = String(Math.floor(now() / 1000));
        const methodPath = `/${req.service.typeName}/${req.method.name}`;
        const body = toBinary(req.method.input, req.message);
        req.header.set(keyHeader, keyId);
        req.header.set(tsHeader, timestamp);
        req.header.set(sigHeader, signHmacPayload(secret, timestamp, methodPath, body));
        return next(req);
      };
    }
    default:
      throw new TypeError(`unsupported auth method for provider "${provider.id}"`);
  }
}

/**
 * Builds a syntactically valid but unaccepted `ServiceAuthConfig` for `provider.authScheme`, used by `runConformance`
 * to verify that the service rejects invalid credentials with `Unauthenticated`. Returns `null` when the scheme
 * carries no application-level credential (`none` or `mtls`).
 */
export function refusedAuthFor(provider: Provider, override?: ServiceAuthConfig): ServiceAuthConfig | null {
  if (provider.authScheme === AuthScheme.NONE || provider.authScheme === AuthScheme.MTLS) return null;
  if (override !== undefined) return override;
  switch (provider.authScheme) {
    case AuthScheme.BEARER_API_KEY:
      return {type: 'bearer_api_key', apiKey: 'conformance-refused-key'};
    case AuthScheme.API_KEY_HEADER:
      return {
        type: 'api_key_header',
        apiKey: 'conformance-refused-key',
        ...(provider.auth?.headerName ? {headerName: provider.auth.headerName} : {}),
      };
    case AuthScheme.BASIC:
      return {type: 'basic', username: 'conformance-refused-user', password: 'conformance-refused-password'};
    case AuthScheme.OAUTH2_CLIENT_CREDENTIALS:
      return {type: 'bearer_token', getToken: () => 'conformance-refused-token'};
    case AuthScheme.HMAC_SHA256:
      return {
        type: 'hmac_sha256',
        keyId: 'conformance-refused-key-id',
        secret: 'conformance-refused-secret',
        ...(provider.auth?.headerName ? {headerName: provider.auth.headerName} : {}),
        ...(provider.auth?.timestampHeader ? {timestampHeader: provider.auth.timestampHeader} : {}),
        ...(provider.auth?.keyIdHeader ? {keyIdHeader: provider.auth.keyIdHeader} : {}),
      };
    default:
      return null;
  }
}
