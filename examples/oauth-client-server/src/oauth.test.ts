import {readdirSync, readFileSync} from 'node:fs';
import {generateLaneKeyPair} from '@getonlane/mcp-payments/signing';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {createOAuthPaidServer} from './app.js';
import {readOAuthClientConfig, readOAuthServerConfig} from './config.js';
import {OAuthMcpClient} from './oauth-client.js';
import {createDevOAuthServer} from './oauth-dev-server.js';
import {
  canonicalResourceUri,
  formatWwwAuthenticateBearer,
  generatePkcePair,
  parseWwwAuthenticateBearer,
  protectedResourceMetadataPath,
  verifyPkceS256,
} from './oauth-types.js';
import {createOAuthTokenVerifier, OAuthVerificationError} from './oauth-verifier.js';

const RESOURCE = new URL('https://oauth-shop.example/mcp');

async function createMockLaneProcessor() {
  const processor = await templateProcessor(RESOURCE);
  return {
    fetchImpl: processor.fetchImpl,
    checkouts: processor.checkouts,
    approve: (checkoutId: string) => processor.approve(checkoutId),
    get charges() {
      return [...processor.checkouts.values()].flatMap((c) => c.charges);
    },
  };
}

function makeRedirectFollowAuthorizer(serverFetch: (req: Request) => Promise<Response>) {
  return async ({authorizationUrl}: {readonly authorizationUrl: URL}) => {
    const res = await serverFetch(new Request(authorizationUrl.href, {method: 'GET', redirect: 'manual'}));
    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    const callbackUrl = new URL(location!);
    return {
      code: callbackUrl.searchParams.get('code') ?? '',
      state: callbackUrl.searchParams.get('state') ?? undefined,
    };
  };
}

describe('oauth-client-server example', () => {
  it('validates PKCE S256, RFC 9728 metadata paths, and WWW-Authenticate challenge headers', () => {
    const pkce = generatePkcePair();
    expect(verifyPkceS256(pkce.codeVerifier, pkce.codeChallenge)).toBe(true);
    expect(verifyPkceS256('wrong-verifier', pkce.codeChallenge)).toBe(false);

    expect(canonicalResourceUri('https://shop.example/mcp/#frag')).toBe('https://shop.example/mcp');
    expect(protectedResourceMetadataPath(new URL('https://shop.example/mcp'))).toBe(
      '/.well-known/oauth-protected-resource/mcp',
    );
    expect(protectedResourceMetadataPath(new URL('https://shop.example/'))).toBe(
      '/.well-known/oauth-protected-resource',
    );

    const header = formatWwwAuthenticateBearer({
      realm: 'mcp',
      resourceMetadata: 'https://shop.example/.well-known/oauth-protected-resource/mcp',
      scope: 'mcp:tools mcp:payments',
      error: 'invalid_token',
      errorDescription: 'Token expired',
    });
    const parsed = parseWwwAuthenticateBearer(header);
    expect(parsed).toEqual({
      realm: 'mcp',
      resourceMetadata: 'https://shop.example/.well-known/oauth-protected-resource/mcp',
      scope: 'mcp:tools mcp:payments',
      error: 'invalid_token',
      errorDescription: 'Token expired',
    });
  });

  it('validates server and client startup config fail-closed', () => {
    expect(() => readOAuthServerConfig({})).toThrow(/LANE_CLIENT_ID/);
    expect(() =>
      readOAuthServerConfig({
        LANE_CLIENT_ID: 'lane_cid_test_1',
        LANE_CLIENT_SECRET: 'lane_cs_test_1',
        RESOURCE: 'https://prod.example/mcp',
      }),
    ).toThrow(/OAUTH_ISSUER/);

    const local = readOAuthServerConfig({
      LANE_CLIENT_ID: 'lane_cid_test_1',
      LANE_CLIENT_SECRET: 'mcps_test_1',
    });
    expect(local.devAuthServer).toBe(true);
    expect(local.resource.href).toBe('http://127.0.0.1:3001/mcp');

    for (const env of [
      {LANE_CLIENT_ID: 'lane_cid_test_1', LANE_CLIENT_SECRET: 'mcps_live_secret_value'},
      {LANE_CLIENT_ID: 'lane_cid_test_1', LANE_CLIENT_SECRET: 'unprefixed_secret_value'},
      {
        LANE_CLIENT_ID: 'lane_cid_test_1',
        LANE_CLIENT_SECRET: 'mcps_live_secret_value',
        RESOURCE: 'https://mcp.example/mcp',
        OAUTH_DEV_AS: 'true',
      },
    ]) {
      expect(() => readOAuthServerConfig(env)).toThrow(/sandbox-only.*OAUTH_ISSUER/s);
      expect(() => readOAuthServerConfig(env)).not.toThrow(/secret_value/);
    }
    expect(
      readOAuthServerConfig({
        LANE_CLIENT_ID: 'lane_cid_test_1',
        LANE_CLIENT_SECRET: 'mcps_live_secret_value',
        OAUTH_ISSUER: 'https://auth.example',
      }).devAuthServer,
    ).toBe(false);

    const prod = readOAuthServerConfig({
      LANE_CLIENT_ID: 'lane_cid_test_1',
      LANE_CLIENT_SECRET: 'lane_cs_test_1',
      RESOURCE: 'https://mcp.example/mcp',
      OAUTH_ISSUER: 'https://auth.example',
    });
    expect(prod.devAuthServer).toBe(false);
    expect(prod.oauthJwksUri?.href).toBe('https://auth.example/.well-known/jwks.json');

    expect(() => readOAuthClientConfig({OAUTH_GRANT_TYPE: 'client_credentials'})).toThrow(/OAUTH_CLIENT_ID/);
    const m2m = readOAuthClientConfig({
      MCP_URL: 'https://mcp.example/mcp',
      OAUTH_CLIENT_ID: 'm2m_1',
      OAUTH_CLIENT_SECRET: 'secret_1',
    });
    expect(m2m.grantType).toBe('client_credentials');
  });

  it('challenges unauthenticated /mcp requests with RFC 9728 WWW-Authenticate and serves metadata', async () => {
    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-1'});
    const mockLane = await createMockLaneProcessor();
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
    });

    const unauth = await app.fetch(
      new Request(RESOURCE.href, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {}}),
      }),
    );
    expect(unauth.status).toBe(401);
    const challenge = parseWwwAuthenticateBearer(unauth.headers.get('www-authenticate'));
    expect(challenge?.resourceMetadata).toBe('https://oauth-shop.example/.well-known/oauth-protected-resource/mcp');

    const prmRes = await app.fetch(new Request(challenge!.resourceMetadata!));
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {resource: string; authorization_servers: string[]};
    expect(prm.resource).toBe('https://oauth-shop.example/mcp');
    expect(prm.authorization_servers).toEqual(['https://oauth-shop.example']);
  });

  it('completes OAuth 2.1 DCR + PKCE S256 end-to-end with @getonlane/mcp-payments fixed and metered tools', async () => {
    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-2'});
    const mockLane = await createMockLaneProcessor();
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
      devAuthServer: {defaultSubject: 'usr_alice_oauth'},
    });

    const appFetch: typeof fetch = (input, init) => app.fetch(new Request(input, init));
    const oauthClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      clientName: 'test-pkce-agent',
      scopes: ['mcp:tools', 'mcp:payments'],
      fetchImpl: appFetch,
      authorize: makeRedirectFollowAuthorizer((req) => app.fetch(req)),
    });

    const mcp = await oauthClient.connectMcpClient();
    try {
      const whoamiRes = await mcp.callTool({name: 'whoami', arguments: {}});
      const whoami = whoamiRes.structuredContent as {sub: string; scopes: string[]; issuer: string};
      expect(whoami.sub).toBe('usr_alice_oauth');
      expect(whoami.scopes).toEqual(['mcp:tools', 'mcp:payments']);
      expect(whoami.issuer).toBe('https://oauth-shop.example');

      const firstPaid = await mcp.callTool({
        name: 'run_analysis',
        arguments: {topic: 'SF public courts', session_id: 'ana-1'},
      });
      const handoff = JSON.parse((firstPaid.content as Array<{text: string}>)[0]!.text) as {
        status: string;
        checkout_id: string;
        maximum_total_cents: number;
      };
      expect(handoff.status).toBe('payment_required');
      expect(handoff.maximum_total_cents).toBe(250);
      expect(mockLane.checkouts.get(handoff.checkout_id)?.sub).toBe('usr_alice_oauth');

      await mockLane.approve(handoff.checkout_id);

      const secondPaid = await mcp.callTool({
        name: 'run_analysis',
        arguments: {topic: 'SF public courts', session_id: 'ana-1'},
      });
      expect(secondPaid.isError, JSON.stringify(secondPaid)).toBeFalsy();
      const paidData = secondPaid.structuredContent as {caller_sub: string; topic: string};
      expect(paidData.caller_sub).toBe('usr_alice_oauth');
      expect(paidData.topic).toBe('SF public courts');

      const firstMetered = await mcp.callTool({
        name: 'start_metered_job',
        arguments: {session_id: 'job-1', items: ['a', 'b', 'c']},
      });
      const meteredHandoff = JSON.parse((firstMetered.content as Array<{text: string}>)[0]!.text) as {
        status: string;
        checkout_id: string;
        maximum_total_cents: number;
      };
      expect(meteredHandoff.status).toBe('payment_required');
      expect(meteredHandoff.maximum_total_cents).toBe(150);

      await mockLane.approve(meteredHandoff.checkout_id);

      const secondMetered = await mcp.callTool({
        name: 'start_metered_job',
        arguments: {session_id: 'job-1', items: ['a', 'b', 'c']},
      });
      expect(secondMetered.isError, JSON.stringify(secondMetered)).toBeFalsy();
      const meteredResult = (secondMetered.structuredContent ??
        JSON.parse((secondMetered.content as Array<{text: string}>)[0]!.text)) as {
        processed_count: number;
        total_cents: number;
      };
      expect(meteredResult.processed_count).toBe(3);
      expect(meteredResult.total_cents).toBe(150);
      expect(mockLane.charges).toHaveLength(4);
    } finally {
      await mcp.close();
    }
  });

  it('supports HTTPS CIMD client attribution, refresh-token rotation, and client_credentials M2M grant', async () => {
    let clockMs = Date.now();
    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-3'});
    const mockLane = await createMockLaneProcessor();
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
      devAuthServer: {
        defaultSubject: 'usr_cimd_user',
        accessTokenTtlSeconds: 60,
        now: () => clockMs,
        clients: [
          {
            clientId: 'm2m_worker_1',
            clientSecret: 'm2m_secret_1',
            tokenEndpointAuthMethod: 'client_secret_basic',
            allowedScopes: ['mcp:tools', 'mcp:payments'],
          },
        ],
      },
    });

    const appFetch: typeof fetch = (input, init) => app.fetch(new Request(input, init));
    const cimdClientId = 'https://agent.acme.example/.well-known/oauth-client.json';
    const cimdClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      clientId: cimdClientId,
      redirectUri: 'http://127.0.0.1:43210/callback',
      fetchImpl: appFetch,
      now: () => clockMs,
      authorize: makeRedirectFollowAuthorizer((req) => app.fetch(req)),
    });

    const firstToken = await cimdClient.getAccessToken();
    expect(firstToken.refreshToken).toBeTruthy();
    const mcpCimd = await cimdClient.connectMcpClient();
    try {
      const whoami = (await mcpCimd.callTool({name: 'whoami', arguments: {}})).structuredContent as {
        sub: string;
        client_resource: string | null;
      };
      expect(whoami.sub).toBe('usr_cimd_user');
      expect(whoami.client_resource).toBe(cimdClientId);

      const handoffRes = await mcpCimd.callTool({name: 'run_analysis', arguments: {topic: 'CIMD test'}});
      const handoff = JSON.parse((handoffRes.content as Array<{text: string}>)[0]!.text) as {checkout_id: string};
      expect(mockLane.checkouts.get(handoff.checkout_id)?.clientResource).toBe(cimdClientId);
    } finally {
      await mcpCimd.close();
    }

    clockMs += 45_000;
    const rotated = await cimdClient.getAccessToken();
    expect(rotated.accessToken).not.toBe(firstToken.accessToken);
    expect(rotated.refreshToken).not.toBe(firstToken.refreshToken);

    const m2mClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      grantType: 'client_credentials',
      clientId: 'm2m_worker_1',
      clientSecret: 'm2m_secret_1',
      fetchImpl: appFetch,
      now: () => clockMs,
    });
    const mcpM2M = await m2mClient.connectMcpClient();
    try {
      const whoami = (await mcpM2M.callTool({name: 'whoami', arguments: {}})).structuredContent as {
        sub: string;
        client_id: string;
        client_resource: string | null;
      };
      expect(whoami.sub).toBe('m2m_worker_1');
      expect(whoami.client_id).toBe('m2m_worker_1');
      expect(whoami.client_resource).toBeNull();
    } finally {
      await mcpM2M.close();
    }
  });

  it('rejects PKCE mismatch, replayed authorization codes, wrong audience, tampered JWTs, and missing scopes', async () => {
    const devAs = await createDevOAuthServer({
      issuer: 'https://as.example',
      allowedResources: [RESOURCE.href],
      supportedScopes: ['mcp:tools', 'mcp:payments'],
    });
    const dcrRes = await devAs.handle(
      new Request('https://as.example/register', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({redirect_uris: ['http://127.0.0.1:9999/callback']}),
      }),
    );
    expect(dcrRes?.status).toBe(201);
    const {client_id: clientId} = (await dcrRes!.json()) as {client_id: string};

    const pkce = generatePkcePair();
    const authUrl = new URL('https://as.example/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/callback');
    authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', RESOURCE.href);
    authUrl.searchParams.set('scope', 'mcp:tools');

    const redirectRes = await devAs.handle(new Request(authUrl.href));
    const code = new URL(redirectRes!.headers.get('location')!).searchParams.get('code')!;

    const wrongVerifier = await devAs.handle(
      new Request('https://as.example/token', {
        method: 'POST',
        headers: {'content-type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: 'http://127.0.0.1:9999/callback',
          code_verifier: 'wrong-pkce-verifier',
          resource: RESOURCE.href,
        }).toString(),
      }),
    );
    expect(wrongVerifier?.status).toBe(400);

    const replayRes = await devAs.handle(
      new Request('https://as.example/token', {
        method: 'POST',
        headers: {'content-type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: 'http://127.0.0.1:9999/callback',
          code_verifier: pkce.codeVerifier,
          resource: RESOURCE.href,
        }).toString(),
      }),
    );
    expect(replayRes?.status).toBe(400);

    const verifier = createOAuthTokenVerifier({
      issuer: 'https://as.example',
      resource: RESOURCE,
      jwks: devAs.jwks,
    });
    const rogueKeys = await generateKeyPair('ES256', {extractable: true});
    const rogueJwk = await exportJWK(rogueKeys.publicKey);
    expect(rogueJwk.kty).toBe('EC');

    const forgedJwt = await new SignJWT({scope: 'mcp:tools'})
      .setProtectedHeader({alg: 'ES256', kid: 'rogue'})
      .setIssuer('https://as.example')
      .setSubject('usr_forged')
      .setAudience(RESOURCE.href)
      .setExpirationTime('5m')
      .sign(rogueKeys.privateKey);
    await expect(verifier.verifyBearerToken(forgedJwt)).rejects.toBeInstanceOf(OAuthVerificationError);

    const wrongAudServer = await createDevOAuthServer({
      issuer: 'https://as.example',
      allowedResources: ['https://other-server.example/mcp'],
      supportedScopes: ['mcp:tools'],
    });
    const wrongAudVerifier = createOAuthTokenVerifier({
      issuer: 'https://as.example',
      resource: RESOURCE,
      jwks: wrongAudServer.jwks,
    });
    wrongAudServer.registerClient({
      clientId: 'c1',
      clientSecret: 's1',
      tokenEndpointAuthMethod: 'client_secret_basic',
    });
    const wrongAudTokenRes = await wrongAudServer.handle(
      new Request('https://as.example/token', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from('c1:s1').toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          resource: 'https://other-server.example/mcp',
        }).toString(),
      }),
    );
    const {access_token: wrongAudJwt} = (await wrongAudTokenRes!.json()) as {access_token: string};
    await expect(wrongAudVerifier.verifyBearerToken(wrongAudJwt)).rejects.toBeInstanceOf(OAuthVerificationError);

    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-4'});
    const mockLane = await createMockLaneProcessor();
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
      devAuthServer: {defaultSubject: 'usr_readonly'},
    });
    const readOnlyClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      scopes: ['mcp:tools'],
      fetchImpl: (input, init) => app.fetch(new Request(input, init)),
      authorize: makeRedirectFollowAuthorizer((req) => app.fetch(req)),
    });
    const mcp = await readOnlyClient.connectMcpClient();
    try {
      const denied = await mcp.callTool({name: 'run_analysis', arguments: {topic: 'denied'}});
      expect(denied.isError).toBe(true);
      expect((denied.content as Array<{text: string}>)[0]!.text).toContain('insufficient_scope');
    } finally {
      await mcp.close();
    }
  });

  it('contains zero single-line prose comments across template source files', () => {
    const dirUrl = new URL('./', import.meta.url);
    const files = readdirSync(dirUrl).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const content = readFileSync(new URL(file, dirUrl), 'utf8');
      const commentLines = content
        .split('\n')
        .map((line, idx) => ({line, num: idx + 1}))
        .filter(({line}) => /^\s*\/\//.test(line));
      expect(commentLines, `Unexpected // comment in ${file}`).toEqual([]);
    }
  });
});
