/**
 * @file Shared OAuth 2.1 types, PKCE S256 helpers, RFC 9728 Protected Resource Metadata path utilities, and
 * `WWW-Authenticate: Bearer` challenge parser/formatter for MCP servers and clients.
 */

import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import type {CallerIdentity} from '@getonlane/mcp-payments';

/** RFC 9728 OAuth 2.0 Protected Resource Metadata document. */
export type ProtectedResourceMetadata = {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported?: readonly string[];
  readonly bearer_methods_supported?: readonly string[];
  readonly resource_name?: string;
};

/** RFC 8414 / OIDC Authorization Server Metadata document. */
export type AuthorizationServerMetadata = {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly jwks_uri?: string;
  readonly registration_endpoint?: string;
  readonly revocation_endpoint?: string;
  readonly response_types_supported?: readonly string[];
  readonly grant_types_supported?: readonly string[];
  readonly code_challenge_methods_supported?: readonly string[];
  readonly token_endpoint_auth_methods_supported?: readonly string[];
  readonly scopes_supported?: readonly string[];
};

/** OAuth 2.1 access and optional refresh token bundle bound to one canonical MCP resource. */
export type OAuthTokenSet = {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly expiresAt: number;
  readonly refreshToken?: string;
  readonly scope?: string;
  readonly resource: string;
};

/** Client credentials registered dynamically (RFC 7591) or configured statically. */
export type OAuthRegisteredClient = {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly redirectUris?: readonly string[];
  readonly tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
};

/** Verified OAuth 2.1 JWT caller mapped directly to `@getonlane/mcp-payments`'s `CallerIdentity`. */
export type VerifiedOAuthCaller = CallerIdentity & {
  readonly clientId?: string;
  readonly scopes: readonly string[];
  readonly issuer: string;
  readonly audience: readonly string[];
  readonly expiresAt: number;
};

/** PKCE S256 verifier and challenge pair. */
export type PkcePair = {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
};

/** Parsed `WWW-Authenticate: Bearer ...` challenge parameters. */
export type BearerChallenge = {
  readonly realm?: string;
  readonly resourceMetadata?: string;
  readonly scope?: string;
  readonly error?: string;
  readonly errorDescription?: string;
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Returns true when `url` is `https://` or loopback `http://` (localhost / 127.0.0.1 / [::1]). */
export function isAllowedOAuthUrl(url: URL): boolean {
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return true;
  return false;
}

/** Normalizes an MCP resource URL per RFC 8707 (drops fragment and enforces HTTPS or localhost HTTP). */
export function canonicalResourceUri(input: string | URL): string {
  const parsed = input instanceof URL ? new URL(input.href) : new URL(input);
  if (!isAllowedOAuthUrl(parsed)) {
    throw new TypeError(`OAuth resource URL must use https (or localhost http): ${parsed.href}`);
  }
  parsed.hash = '';
  const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}${parsed.search}`;
}

/** Builds the RFC 9728 well-known Protected Resource Metadata pathname for `resource`. */
export function protectedResourceMetadataPath(resource: URL): string {
  const cleanPath = resource.pathname.replace(/\/+$/, '');
  if (!cleanPath || cleanPath === '/') {
    return '/.well-known/oauth-protected-resource';
  }
  return `/.well-known/oauth-protected-resource${cleanPath}`;
}

/** Builds the full RFC 9728 Protected Resource Metadata URL for `resource`. */
export function protectedResourceMetadataUrl(resource: URL): string {
  return new URL(protectedResourceMetadataPath(resource), resource.origin).href;
}

/** Generates a random base64url state or nonce token (`bytes` random bytes, default 24). */
export function randomUrlToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

/** Generates a PKCE S256 verifier/challenge pair per RFC 7636. */
export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return {codeVerifier, codeChallenge, codeChallengeMethod: 'S256'};
}

/** Verifies a PKCE S256 `codeVerifier` against `expectedChallenge` using constant-time comparison. */
export function verifyPkceS256(codeVerifier: string, expectedChallenge: string): boolean {
  if (!codeVerifier || !expectedChallenge) return false;
  const computed = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(expectedChallenge, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Constant-time string comparison for secrets and state tokens. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Formats an RFC 6750 / RFC 9728 `WWW-Authenticate: Bearer` response header value. */
export function formatWwwAuthenticateBearer(params: BearerChallenge): string {
  const parts: string[] = [];
  const push = (key: string, value: string | undefined) => {
    if (!value) return;
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    parts.push(`${key}="${escaped}"`);
  };
  push('realm', params.realm ?? 'mcp');
  push('resource_metadata', params.resourceMetadata);
  push('scope', params.scope);
  push('error', params.error);
  push('error_description', params.errorDescription);
  return `Bearer ${parts.join(', ')}`;
}

/** Parses `WWW-Authenticate: Bearer ...` parameters (`realm`, `resource_metadata`, `scope`, `error`, `error_description`). */
export function parseWwwAuthenticateBearer(header: string | null | undefined): BearerChallenge | null {
  if (!header || !/^Bearer\b/i.test(header.trim())) return null;
  const rest = header.trim().replace(/^Bearer\s*/i, '');
  const values = new Map<string, string>();
  const paramRe = /([a-zA-Z0-9_]+)=(?:"((?:\\.|[^"\\])*)"|([^,\s]+))/g;
  for (const match of rest.matchAll(paramRe)) {
    const key = match[1]?.toLowerCase();
    const raw = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : (match[3] ?? '');
    if (key) values.set(key, raw);
  }
  return {
    ...(values.has('realm') ? {realm: values.get('realm')} : {}),
    ...(values.has('resource_metadata') ? {resourceMetadata: values.get('resource_metadata')} : {}),
    ...(values.has('scope') ? {scope: values.get('scope')} : {}),
    ...(values.has('error') ? {error: values.get('error')} : {}),
    ...(values.has('error_description') ? {errorDescription: values.get('error_description')} : {}),
  };
}

/** Splits a space-delimited OAuth scope string or array into deduplicated scope names. */
export function parseScopeList(input: unknown): readonly string[] {
  if (typeof input === 'string') {
    return [...new Set(input.split(/\s+/).map((s) => s.trim()).filter(Boolean))];
  }
  if (Array.isArray(input)) {
    return [
      ...new Set(
        input
          .filter((item): item is string => typeof item === 'string')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
  }
  return [];
}

/** Extracts an HTTPS Client ID Metadata Document URL when `clientId` is a valid HTTPS URL; otherwise `undefined`. */
export function clientResourceFromClaim(clientId: unknown): string | undefined {
  if (typeof clientId !== 'string') return undefined;
  const trimmed = clientId.trim();
  if (!trimmed.startsWith('https://') || !URL.canParse(trimmed)) return undefined;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
  parsed.hash = '';
  return parsed.href;
}
