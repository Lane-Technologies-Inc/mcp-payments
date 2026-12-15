/**
 * @file Reusable MCP OAuth 2.1 client (`OAuthMcpClient`): RFC 9728 Protected Resource Metadata discovery, RFC 8414 /
 * OIDC Authorization Server discovery, RFC 7591 Dynamic Client Registration or pre-registered / CIMD clients,
 * Authorization Code + PKCE S256 with RFC 8707 `resource` binding, refresh-token rotation, `client_credentials`, and
 * authenticated `@modelcontextprotocol/client` transport wiring.
 */

import {createServer, type Server} from 'node:http';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {
  canonicalResourceUri,
  generatePkcePair,
  isAllowedOAuthUrl,
  parseWwwAuthenticateBearer,
  protectedResourceMetadataPath,
  randomUrlToken,
  safeEqual,
  type AuthorizationServerMetadata,
  type OAuthRegisteredClient,
  type OAuthTokenSet,
  type ProtectedResourceMetadata,
} from './oauth-types.js';

/** Interactive or programmatic callback invoked when the OAuth client needs browser authorization. */
export type OAuthAuthorizeHandler = (params: {
  readonly authorizationUrl: URL;
  readonly redirectUri: string;
  readonly state: string;
}) => Promise<{readonly code: string; readonly state?: string}>;

/** Optional persistence adapter for caching tokens across runs (default: in-memory only). */
export type OAuthTokenStore = {
  load(): Promise<OAuthTokenSet | null> | OAuthTokenSet | null;
  save(tokens: OAuthTokenSet | null): Promise<void> | void;
};

/** Options accepted by `OAuthMcpClient`. */
export type OAuthMcpClientOptions = {
  readonly mcpUrl: string | URL;
  readonly clientName?: string;
  readonly grantType?: 'authorization_code' | 'client_credentials';
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scopes?: readonly string[];
  readonly redirectUri?: string;
  readonly loginHint?: string;
  readonly authorize?: OAuthAuthorizeHandler;
  readonly onAuthorizationUrl?: (url: URL) => void | Promise<void>;
  readonly tokenStore?: OAuthTokenStore;
  readonly refreshSkewSeconds?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
};

/** Discovered OAuth metadata pair for one MCP server. */
export type DiscoveredOAuthConfig = {
  readonly resourceMetadata: ProtectedResourceMetadata;
  readonly authServerMetadata: AuthorizationServerMetadata;
};

/** Discovers RFC 9728 Protected Resource Metadata for `mcpUrl`, honoring an optional `WWW-Authenticate` challenge. */
export async function discoverProtectedResource(
  mcpUrl: string | URL,
  opts: {readonly fetchImpl?: typeof fetch; readonly wwwAuthenticate?: string | null} = {},
): Promise<ProtectedResourceMetadata> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const resourceUrl = new URL(mcpUrl instanceof URL ? mcpUrl.href : mcpUrl);
  const candidates: string[] = [];

  const challenge = parseWwwAuthenticateBearer(opts.wwwAuthenticate);
  if (challenge?.resourceMetadata) {
    const challengedUrl = new URL(challenge.resourceMetadata);
    if (!isAllowedOAuthUrl(challengedUrl)) {
      throw new Error(`Refusing disallowed resource_metadata URL: ${challengedUrl.href}`);
    }
    candidates.push(challengedUrl.href);
  }

  const pathScoped = new URL(protectedResourceMetadataPath(resourceUrl), resourceUrl.origin).href;
  const rootScoped = new URL('/.well-known/oauth-protected-resource', resourceUrl.origin).href;
  for (const candidate of [pathScoped, rootScoped]) {
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }

  let lastStatus = 0;
  for (const candidate of candidates) {
    const res = await fetchImpl(candidate, {method: 'GET', headers: {accept: 'application/json'}});
    lastStatus = res.status;
    if (!res.ok) continue;
    const body = (await res.json()) as Partial<ProtectedResourceMetadata>;
    if (
      typeof body.resource === 'string' &&
      Array.isArray(body.authorization_servers) &&
      body.authorization_servers.length > 0
    ) {
      return body as ProtectedResourceMetadata;
    }
  }
  throw new Error(
    `Could not discover RFC 9728 Protected Resource Metadata for ${resourceUrl.href} (last status ${lastStatus})`,
  );
}

/** Discovers RFC 8414 / OpenID Connect Authorization Server Metadata for `issuer`. */
export async function discoverAuthorizationServer(
  issuer: string,
  opts: {readonly fetchImpl?: typeof fetch} = {},
): Promise<AuthorizationServerMetadata> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const issuerUrl = new URL(issuer);
  if (!isAllowedOAuthUrl(issuerUrl)) {
    throw new Error(`Refusing disallowed OAuth issuer URL: ${issuer}`);
  }
  const cleanPath = issuerUrl.pathname.replace(/\/+$/, '');
  const candidates = [
    ...(cleanPath
      ? [
          `${issuerUrl.origin}/.well-known/oauth-authorization-server${cleanPath}`,
          `${issuerUrl.origin}/.well-known/openid-configuration${cleanPath}`,
          `${issuerUrl.origin}${cleanPath}/.well-known/openid-configuration`,
        ]
      : []),
    `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
    `${issuerUrl.origin}/.well-known/openid-configuration`,
  ];

  let lastStatus = 0;
  for (const candidate of candidates) {
    const res = await fetchImpl(candidate, {method: 'GET', headers: {accept: 'application/json'}});
    lastStatus = res.status;
    if (!res.ok) continue;
    const body = (await res.json()) as Partial<AuthorizationServerMetadata>;
    if (typeof body.issuer === 'string' && typeof body.token_endpoint === 'string') {
      return body as AuthorizationServerMetadata;
    }
  }
  throw new Error(`Could not discover OAuth Authorization Server Metadata for ${issuer} (last status ${lastStatus})`);
}

/** Starts a temporary loopback callback HTTP listener (`http://127.0.0.1:<port>/callback`) for browser PKCE sign-in. */
export async function startLoopbackCallbackServer(timeoutMs = 180_000): Promise<{
  readonly redirectUri: string;
  waitForCallback(): Promise<{readonly code: string; readonly state?: string}>;
  close(): Promise<void>;
}> {
  let resolveCallback!: (value: {readonly code: string; readonly state?: string}) => void;
  let rejectCallback!: (err: Error) => void;
  const callbackPromise = new Promise<{readonly code: string; readonly state?: string}>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404, {'content-type': 'text/plain'}).end('Not Found');
      return;
    }
    const err = reqUrl.searchParams.get('error');
    const code = reqUrl.searchParams.get('code');
    const state = reqUrl.searchParams.get('state') ?? undefined;
    if (err) {
      const desc = reqUrl.searchParams.get('error_description') ?? err;
      res.writeHead(400, {'content-type': 'text/html; charset=utf-8'}).end(
        '<!doctype html><h1>Authorization failed</h1><p>You can close this tab.</p>',
      );
      rejectCallback(new Error(`OAuth authorization error: ${desc}`));
      return;
    }
    if (!code) {
      res.writeHead(400, {'content-type': 'text/plain'}).end('Missing code parameter');
      return;
    }
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}).end(
      '<!doctype html><h1>Signed in</h1><p>Authorization complete. You can close this tab and return to your terminal.</p>',
    );
    resolveCallback({code, ...(state ? {state} : {})});
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Could not bind loopback callback listener');
  }
  const redirectUri = `http://127.0.0.1:${addr.port}/callback`;

  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  return {
    redirectUri,
    async waitForCallback() {
      const timer = setTimeout(() => {
        rejectCallback(new Error('Timed out waiting for OAuth browser callback'));
      }, timeoutMs);
      try {
        return await callbackPromise;
      } finally {
        clearTimeout(timer);
        await close();
      }
    },
    close,
  };
}

/**
 * Reusable MCP OAuth 2.1 client that discovers server auth metadata, registers or uses a configured client, acquires
 * and refreshes RFC 8707 resource-bound JWTs, and returns an authenticated `@modelcontextprotocol/client` handle.
 */
export class OAuthMcpClient {
  readonly mcpUrl: URL;
  readonly canonicalResource: string;
  readonly clientName: string;
  readonly grantType: 'authorization_code' | 'client_credentials';

  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly refreshSkewMs: number;
  private readonly scopes?: readonly string[];
  private readonly configuredRedirectUri?: string;
  private readonly loginHint?: string;
  private readonly authorizeHandler?: OAuthAuthorizeHandler;
  private readonly onAuthorizationUrl?: (url: URL) => void | Promise<void>;
  private readonly tokenStore?: OAuthTokenStore;

  private discovered: DiscoveredOAuthConfig | null = null;
  private client: OAuthRegisteredClient | null = null;
  private tokens: OAuthTokenSet | null = null;

  constructor(opts: OAuthMcpClientOptions) {
    this.mcpUrl = opts.mcpUrl instanceof URL ? new URL(opts.mcpUrl.href) : new URL(opts.mcpUrl);
    this.canonicalResource = canonicalResourceUri(this.mcpUrl);
    this.clientName = opts.clientName ?? 'lane-oauth-mcp-client';
    this.grantType = opts.grantType ?? (opts.clientSecret && !opts.authorize ? 'client_credentials' : 'authorization_code');
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.nowMs = opts.now ?? (() => Date.now());
    this.refreshSkewMs = (opts.refreshSkewSeconds ?? 30) * 1000;
    this.scopes = opts.scopes;
    this.configuredRedirectUri = opts.redirectUri;
    this.loginHint = opts.loginHint;
    this.authorizeHandler = opts.authorize;
    this.onAuthorizationUrl = opts.onAuthorizationUrl;
    this.tokenStore = opts.tokenStore;
    if (opts.clientId) {
      this.client = {
        clientId: opts.clientId,
        ...(opts.clientSecret ? {clientSecret: opts.clientSecret} : {}),
        ...(opts.redirectUri ? {redirectUris: [opts.redirectUri]} : {}),
        tokenEndpointAuthMethod: opts.clientSecret ? 'client_secret_basic' : 'none',
      };
    }
  }

  /** Discovers RFC 9728 Protected Resource Metadata and RFC 8414 Authorization Server Metadata for the MCP server. */
  async discover(wwwAuthenticate?: string | null): Promise<DiscoveredOAuthConfig> {
    if (this.discovered && !wwwAuthenticate) return this.discovered;
    const resourceMetadata = await discoverProtectedResource(this.mcpUrl, {
      fetchImpl: this.fetchImpl,
      wwwAuthenticate,
    });
    const issuer = resourceMetadata.authorization_servers[0]!;
    const authServerMetadata = await discoverAuthorizationServer(issuer, {fetchImpl: this.fetchImpl});
    this.discovered = {resourceMetadata, authServerMetadata};
    return this.discovered;
  }

  /** Returns the current cached token set without triggering network calls. */
  currentTokens(): OAuthTokenSet | null {
    return this.tokens;
  }

  /** Ensures a valid, non-expired OAuth 2.1 access token bound to `this.canonicalResource`, refreshing or logging in as needed. */
  async getAccessToken(opts: {readonly forceRefresh?: boolean; readonly wwwAuthenticate?: string | null} = {}): Promise<OAuthTokenSet> {
    if (!this.tokens && this.tokenStore) {
      this.tokens = await this.tokenStore.load();
    }
    if (!opts.forceRefresh && this.tokens && this.tokens.expiresAt - this.refreshSkewMs > this.nowMs()) {
      return this.tokens;
    }

    const config = await this.discover(opts.wwwAuthenticate);
    if (this.tokens?.refreshToken && this.client) {
      try {
        const refreshed = await this.exchangeRefreshToken(config.authServerMetadata, this.client, this.tokens.refreshToken);
        await this.storeTokens(refreshed);
        return refreshed;
      } catch (refreshErr) {
        await this.storeTokens(null);
        if (!(refreshErr instanceof Error)) throw refreshErr;
      }
    }

    const fresh =
      this.grantType === 'client_credentials'
        ? await this.authorizeWithClientCredentials(config)
        : await this.authorizeWithPkce(config);
    await this.storeTokens(fresh);
    return fresh;
  }

  /** Wraps `fetch` to inject `Authorization: Bearer` tokens and automatically retry once on `401 Unauthorized`. */
  createAuthorizedFetch(): typeof fetch {
    const authorizedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const tokenSet = await this.getAccessToken();
      const firstReq = new Request(input, init);
      const retryClone = firstReq.clone();
      firstReq.headers.set('authorization', `Bearer ${tokenSet.accessToken}`);
      const firstRes = await this.fetchImpl(firstReq);
      if (firstRes.status !== 401) return firstRes;

      const wwwAuth = firstRes.headers.get('www-authenticate');
      const refreshed = await this.getAccessToken({forceRefresh: true, wwwAuthenticate: wwwAuth});
      retryClone.headers.set('authorization', `Bearer ${refreshed.accessToken}`);
      return this.fetchImpl(retryClone);
    };
    return authorizedFetch as typeof fetch;
  }

  /** Connects an authenticated `@modelcontextprotocol/client` `Client` over Streamable HTTP using OAuth 2.1. */
  async connectMcpClient(): Promise<Client> {
    await this.getAccessToken();
    const mcpClient = new Client({name: this.clientName, version: '0.1.0'});
    const transport = new StreamableHTTPClientTransport(this.mcpUrl, {
      fetch: this.createAuthorizedFetch(),
    });
    await mcpClient.connect(transport);
    return mcpClient;
  }

  private async storeTokens(tokens: OAuthTokenSet | null): Promise<void> {
    this.tokens = tokens;
    if (this.tokenStore) {
      await this.tokenStore.save(tokens);
    }
  }

  private effectiveScopes(config: DiscoveredOAuthConfig): readonly string[] {
    if (this.scopes && this.scopes.length > 0) return this.scopes;
    if (config.resourceMetadata.scopes_supported && config.resourceMetadata.scopes_supported.length > 0) {
      return config.resourceMetadata.scopes_supported;
    }
    return config.authServerMetadata.scopes_supported ?? [];
  }

  private async ensureClient(
    authServer: AuthorizationServerMetadata,
    redirectUri?: string,
  ): Promise<OAuthRegisteredClient> {
    if (this.client) return this.client;
    if (!authServer.registration_endpoint) {
      throw new Error(
        'No OAuth clientId configured and authorization server does not expose a RFC 7591 registration_endpoint',
      );
    }
    const isM2M = this.grantType === 'client_credentials';
    const body = {
      client_name: this.clientName,
      redirect_uris: redirectUri ? [redirectUri] : [],
      grant_types: isM2M ? ['client_credentials'] : ['authorization_code', 'refresh_token'],
      response_types: isM2M ? [] : ['code'],
      token_endpoint_auth_method: isM2M ? 'client_secret_basic' : 'none',
    };
    const res = await this.fetchImpl(authServer.registration_endpoint, {
      method: 'POST',
      headers: {'content-type': 'application/json', accept: 'application/json'},
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Dynamic Client Registration failed (HTTP ${res.status}): ${await res.text()}`);
    }
    const registered = (await res.json()) as {
      client_id?: string;
      client_secret?: string;
      redirect_uris?: string[];
      token_endpoint_auth_method?: 'none' | 'client_secret_basic' | 'client_secret_post';
    };
    if (!registered.client_id) {
      throw new Error('Dynamic Client Registration response omitted client_id');
    }
    this.client = {
      clientId: registered.client_id,
      ...(registered.client_secret ? {clientSecret: registered.client_secret} : {}),
      ...(registered.redirect_uris ? {redirectUris: registered.redirect_uris} : {}),
      tokenEndpointAuthMethod:
        registered.token_endpoint_auth_method ?? (registered.client_secret ? 'client_secret_basic' : 'none'),
    };
    return this.client;
  }

  private async authorizeWithPkce(config: DiscoveredOAuthConfig): Promise<OAuthTokenSet> {
    const loopback = this.authorizeHandler ? null : await startLoopbackCallbackServer();
    try {
      const redirectUri = loopback ? loopback.redirectUri : (this.configuredRedirectUri ?? 'http://127.0.0.1/callback');
      const client = await this.ensureClient(config.authServerMetadata, redirectUri);
      const pkce = generatePkcePair();
      const state = randomUrlToken(16);
      const scopes = this.effectiveScopes(config);

      const authUrl = new URL(config.authServerMetadata.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', client.clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
      authUrl.searchParams.set('code_challenge_method', pkce.codeChallengeMethod);
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('resource', this.canonicalResource);
      if (scopes.length > 0) authUrl.searchParams.set('scope', scopes.join(' '));
      if (this.loginHint) authUrl.searchParams.set('login_hint', this.loginHint);

      let callback: {readonly code: string; readonly state?: string};
      if (this.authorizeHandler) {
        callback = await this.authorizeHandler({authorizationUrl: authUrl, redirectUri, state});
      } else {
        if (this.onAuthorizationUrl) {
          await this.onAuthorizationUrl(authUrl);
        }
        callback = await loopback!.waitForCallback();
      }
      if (!callback.state || !safeEqual(callback.state, state)) {
        throw new Error('OAuth callback state mismatch');
      }

      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: callback.code,
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
        resource: this.canonicalResource,
      });
      return await this.requestTokenEndpoint(config.authServerMetadata.token_endpoint, client, form);
    } finally {
      if (loopback) await loopback.close();
    }
  }

  private async authorizeWithClientCredentials(config: DiscoveredOAuthConfig): Promise<OAuthTokenSet> {
    const client = await this.ensureClient(config.authServerMetadata);
    if (!client.clientSecret) {
      throw new Error('client_credentials grant requires a confidential client with clientSecret');
    }
    const scopes = this.effectiveScopes(config);
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      resource: this.canonicalResource,
      ...(scopes.length > 0 ? {scope: scopes.join(' ')} : {}),
    });
    return this.requestTokenEndpoint(config.authServerMetadata.token_endpoint, client, form);
  }

  private async exchangeRefreshToken(
    authServer: AuthorizationServerMetadata,
    client: OAuthRegisteredClient,
    refreshToken: string,
  ): Promise<OAuthTokenSet> {
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      resource: this.canonicalResource,
    });
    return this.requestTokenEndpoint(authServer.token_endpoint, client, form);
  }

  private async requestTokenEndpoint(
    tokenEndpoint: string,
    client: OAuthRegisteredClient,
    form: URLSearchParams,
  ): Promise<OAuthTokenSet> {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    if (client.clientSecret && client.tokenEndpointAuthMethod === 'client_secret_basic') {
      const encoded = Buffer.from(
        `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`,
        'utf8',
      ).toString('base64');
      headers.authorization = `Basic ${encoded}`;
    } else {
      form.set('client_id', client.clientId);
      if (client.clientSecret) form.set('client_secret', client.clientSecret);
    }

    const res = await this.fetchImpl(tokenEndpoint, {
      method: 'POST',
      headers,
      body: form.toString(),
    });
    if (!res.ok) {
      throw new Error(`OAuth token endpoint returned HTTP ${res.status}: ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      access_token?: string;
      token_type?: string;
      expires_in?: number;
      refresh_token?: string;
      scope?: string;
    };
    if (!payload.access_token) {
      throw new Error('OAuth token response omitted access_token');
    }
    const expiresInSec = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 300;
    return {
      accessToken: payload.access_token,
      tokenType: payload.token_type ?? 'Bearer',
      expiresAt: this.nowMs() + expiresInSec * 1000,
      ...(payload.refresh_token ? {refreshToken: payload.refresh_token} : {}),
      ...(payload.scope ? {scope: payload.scope} : {}),
      resource: this.canonicalResource,
    };
  }
}
