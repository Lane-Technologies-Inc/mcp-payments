/**
 * @file Startup configuration validation for the OAuth 2.1 MCP server and client template.
 */

import {isAllowedOAuthUrl, parseScopeList} from './oauth-types.js';

/** Validated configuration for the OAuth 2.1 protected MCP server. */
export type OAuthServerTemplateConfig = {
  readonly port: number;
  readonly resource: URL;
  readonly apiKey?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly oauthIssuer?: string;
  readonly oauthJwksUri?: URL;
  readonly oauthScopes: readonly string[];
  readonly devAuthServer: boolean;
  readonly devSubject: string;
  readonly webhookSecret?: string;
};

/** Validated configuration for the OAuth 2.1 MCP CLI client. */
export type OAuthClientTemplateConfig = {
  readonly mcpUrl: URL;
  readonly clientName: string;
  readonly grantType: 'authorization_code' | 'client_credentials';
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scopes?: readonly string[];
  readonly loginHint?: string;
};

function optionalTrimmed(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function parsePort(raw: string | undefined, fallback = 3001): number {
  const port = Number(raw ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${raw ?? ''}". Expected an integer between 1 and 65535.`);
  }
  return port;
}

function parseAllowedUrl(raw: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ${name} "${raw}". Expected an absolute https:// or localhost http:// URL.`);
  }
  if (!isAllowedOAuthUrl(url)) {
    throw new Error(`${name} must use https:// (or http://localhost for local development): ${raw}`);
  }
  return url;
}

/** Reads and validates environment variables for the OAuth-protected MCP payments server. */
export function readOAuthServerConfig(env: NodeJS.ProcessEnv = process.env): OAuthServerTemplateConfig {
  const port = parsePort(env.PORT, 3001);
  const resource = parseAllowedUrl(optionalTrimmed(env, 'RESOURCE') ?? `http://127.0.0.1:${port}/mcp`, 'RESOURCE');
  const apiKey = optionalTrimmed(env, 'LANE_API_KEY');
  const clientId = optionalTrimmed(env, 'LANE_CLIENT_ID');
  const clientSecret = optionalTrimmed(env, 'LANE_CLIENT_SECRET');
  if (!apiKey && !(clientId && clientSecret)) {
    throw new Error(
      'Missing LANE_API_KEY (or LANE_CLIENT_ID + LANE_CLIENT_SECRET). Keep credentials in a gitignored .env file or secret manager.',
    );
  }
  if ((clientId && !clientSecret && !apiKey) || (!clientId && clientSecret)) {
    throw new Error('Set both LANE_CLIENT_ID and LANE_CLIENT_SECRET for HTTP Basic auth, or set LANE_API_KEY.');
  }

  const oauthIssuerRaw = optionalTrimmed(env, 'OAUTH_ISSUER');
  const oauthJwksRaw = optionalTrimmed(env, 'OAUTH_JWKS_URI');
  if (oauthJwksRaw && !oauthIssuerRaw) {
    throw new Error('OAUTH_JWKS_URI requires OAUTH_ISSUER.');
  }
  const oauthIssuer = oauthIssuerRaw ? parseAllowedUrl(oauthIssuerRaw, 'OAUTH_ISSUER').href.replace(/\/+$/, '') : undefined;
  const oauthJwksUri = oauthJwksRaw
    ? parseAllowedUrl(oauthJwksRaw, 'OAUTH_JWKS_URI')
    : oauthIssuer
      ? new URL('/.well-known/jwks.json', `${oauthIssuer}/`)
      : undefined;

  const isLocal = resource.hostname === 'localhost' || resource.hostname === '127.0.0.1' || resource.hostname === '[::1]';
  const explicitDev = optionalTrimmed(env, 'OAUTH_DEV_AS');
  const devAuthServer = explicitDev !== undefined ? explicitDev === 'true' : !oauthIssuer && isLocal;
  if (!oauthIssuer && !devAuthServer) {
    throw new Error(
      'Missing OAUTH_ISSUER for non-localhost RESOURCE. Configure OAUTH_ISSUER and OAUTH_JWKS_URI from your OAuth 2.1 identity provider.',
    );
  }

  const rawScopes = optionalTrimmed(env, 'OAUTH_SCOPES');
  const oauthScopes = rawScopes ? parseScopeList(rawScopes) : ['mcp:tools', 'mcp:payments'];

  return {
    port,
    resource,
    ...(apiKey ? {apiKey} : {}),
    ...(clientId ? {clientId} : {}),
    ...(clientSecret ? {clientSecret} : {}),
    ...(oauthIssuer ? {oauthIssuer} : {}),
    ...(oauthJwksUri ? {oauthJwksUri} : {}),
    oauthScopes,
    devAuthServer,
    devSubject: optionalTrimmed(env, 'OAUTH_DEV_SUBJECT') ?? 'usr_demo_player',
    ...(optionalTrimmed(env, 'LANE_WEBHOOK_SECRET') ? {webhookSecret: optionalTrimmed(env, 'LANE_WEBHOOK_SECRET')} : {}),
  };
}

/** Reads and validates environment variables for the OAuth 2.1 MCP CLI client. */
export function readOAuthClientConfig(env: NodeJS.ProcessEnv = process.env): OAuthClientTemplateConfig {
  const mcpUrl = parseAllowedUrl(optionalTrimmed(env, 'MCP_URL') ?? 'http://127.0.0.1:3001/mcp', 'MCP_URL');
  const clientId = optionalTrimmed(env, 'OAUTH_CLIENT_ID');
  const clientSecret = optionalTrimmed(env, 'OAUTH_CLIENT_SECRET');
  const rawGrant = optionalTrimmed(env, 'OAUTH_GRANT_TYPE');
  const grantType =
    rawGrant === 'client_credentials' || rawGrant === 'authorization_code'
      ? rawGrant
      : clientSecret
        ? 'client_credentials'
        : 'authorization_code';
  if (grantType === 'client_credentials' && (!clientId || !clientSecret)) {
    throw new Error('OAUTH_GRANT_TYPE=client_credentials requires OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET.');
  }
  const rawScopes = optionalTrimmed(env, 'OAUTH_SCOPES');
  const scopes = rawScopes ? parseScopeList(rawScopes) : undefined;
  const loginHint = optionalTrimmed(env, 'OAUTH_LOGIN_HINT');

  return {
    mcpUrl,
    clientName: optionalTrimmed(env, 'OAUTH_CLIENT_NAME') ?? 'lane-oauth-mcp-client',
    grantType,
    ...(clientId ? {clientId} : {}),
    ...(clientSecret ? {clientSecret} : {}),
    ...(scopes && scopes.length > 0 ? {scopes} : {}),
    ...(loginHint ? {loginHint} : {}),
  };
}
