import {describe, expect, it} from 'vitest';
import {CheckoutService} from '@getonlane/mcp-payments-proto/processor/v1';
import {API_VERSION} from '../definitions.js';
import {createLanePayments, defineProvider, generateLaneKeyPair, LANE_PROCESSOR, type Provider, type ServiceAuthConfig} from '../index.js';
import {runConformance} from '../conformance.js';
import {channelFor, LaneManagedApiError, processorClients} from './connect.js';
import {createCustomProcessor, type CustomProcessorAuthConfig} from '../../../../examples/custom-processor/src/server.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const ACTOR = {type: {case: 'merchant' as const, value: {}}};
const RESOURCE = new URL('https://shop.auth-test.example/mcp');
const SECRET = 'super-secret-value-never-echo';

const baseProvider = (overrides: Record<string, unknown>): Provider =>
  defineProvider({
    id: 'auth-test',
    displayName: 'Auth Test Processor',
    role: 'ROLE_PROCESSOR',
    baseUrl: 'https://pay.auth-test.example',
    protocol: 'PROTOCOL_CONNECT',
    authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
    apiVersion: API_VERSION,
    apiVersionHeader: 'mcp-payments-version',
    keys: {issuer: 'https://pay.auth-test.example/client', jwksUrl: 'https://pay.auth-test.example/.well-known/jwks.json'},
    processor: {services: [CheckoutService.typeName]},
    ...overrides,
  });

const mockCheckout = () =>
  laneMock(
    (router) => {
      router.service(CheckoutService, {
        getCheckout: async () => ({outcome: {case: 'read', value: {}}}),
      });
    },
    'https://pay.auth-test.example',
  );

describe('service authentication methods (ServiceAuthConfig + channelFor + createLanePayments)', () => {
  it('supports api_key_header with default x-api-key and provider-declared custom header', async () => {
    const defaultMock = mockCheckout();
    const defaultProvider = baseProvider({authScheme: 'AUTH_SCHEME_API_KEY_HEADER'});
    await processorClients(channelFor(defaultProvider, {auth: {type: 'api_key_header', apiKey: '  ak_default  '}, fetchImpl: defaultMock.fetch}))
      .checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    expect(defaultMock.sent[0]!.headers.get('x-api-key')).toBe('ak_default');
    expect(defaultMock.sent[0]!.headers.get('authorization')).toBeNull();

    const customMock = mockCheckout();
    const customProvider = baseProvider({authScheme: 'AUTH_SCHEME_API_KEY_HEADER', auth: {headerName: 'X-Acme-Key'}});
    await processorClients(channelFor(customProvider, {auth: {type: 'api_key_header', apiKey: 'ak_custom'}, fetchImpl: customMock.fetch}))
      .checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    expect(customMock.sent[0]!.headers.get('x-acme-key')).toBe('ak_custom');
  });

  it('supports HTTP Basic authentication', async () => {
    const mock = mockCheckout();
    const provider = baseProvider({authScheme: 'AUTH_SCHEME_BASIC'});
    await processorClients(channelFor(provider, {auth: {type: 'basic', username: 'svc_merchant', password: 'p:w'}, fetchImpl: mock.fetch}))
      .checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    const expected = `Basic ${Buffer.from('svc_merchant:p:w', 'utf8').toString('base64')}`;
    expect(mock.sent[0]!.headers.get('authorization')).toBe(expected);
  });

  it('supports dynamic bearer_token providers for bearer_api_key and oauth2_client_credentials schemes', async () => {
    const mock = mockCheckout();
    let count = 0;
    const provider = baseProvider({authScheme: 'AUTH_SCHEME_BEARER_API_KEY'});
    const rpc = processorClients(channelFor(provider, {auth: {type: 'bearer_token', getToken: async () => `tok_${++count}`}, fetchImpl: mock.fetch}));
    await rpc.checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    await rpc.checkout.getCheckout({checkoutId: 'chk_2', actor: ACTOR});
    expect(mock.sent.map((s) => s.headers.get('authorization'))).toEqual(['Bearer tok_1', 'Bearer tok_2']);
  });

  it('supports oauth2_client_credentials with token caching, concurrent coalescing, expiry refresh, and failure mapping', async () => {
    const mock = mockCheckout();
    const tokenCalls: Array<{auth: string | null; body: string}> = [];
    let currentTime = 1_700_000_000_000;
    let issued = 0;

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://auth.auth-test.example/oauth/token') {
        const headers = new Headers(init?.headers);
        tokenCalls.push({auth: headers.get('authorization'), body: String(init?.body ?? '')});
        return Response.json({access_token: `oauth_tok_${++issued}`, token_type: 'Bearer', expires_in: 120});
      }
      return mock.fetch(input, init);
    }) as typeof fetch;

    const provider = baseProvider({
      authScheme: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS',
      auth: {tokenUrl: 'https://auth.auth-test.example/oauth/token', scopes: ['payments:write', 'vault:read']},
    });
    const rpc = processorClients(
      channelFor(provider, {
        auth: {type: 'oauth2_client_credentials', clientId: 'cid_1', clientSecret: 'csec_1'},
        fetchImpl,
        now: () => currentTime,
      }),
    );

    await Promise.all([
      rpc.checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR}),
      rpc.checkout.getCheckout({checkoutId: 'chk_2', actor: ACTOR}),
    ]);
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]!.auth).toBe(`Basic ${Buffer.from('cid_1:csec_1', 'utf8').toString('base64')}`);
    expect(tokenCalls[0]!.body).toBe('grant_type=client_credentials&scope=payments%3Awrite+vault%3Aread');
    expect(mock.sent.map((s) => s.headers.get('authorization'))).toEqual(['Bearer oauth_tok_1', 'Bearer oauth_tok_1']);

    currentTime += 95_000;
    await rpc.checkout.getCheckout({checkoutId: 'chk_3', actor: ACTOR});
    expect(tokenCalls).toHaveLength(2);
    expect(mock.sent[2]!.headers.get('authorization')).toBe('Bearer oauth_tok_2');

    const failFetch = (async () => Response.json({error: 'invalid_client'}, {status: 401})) as typeof fetch;
    const failingRpc = processorClients(
      channelFor(provider, {
        auth: {type: 'oauth2_client_credentials', clientId: 'bad', clientSecret: 'bad'},
        fetchImpl: failFetch,
      }),
    );
    const err = await failingRpc.checkout.getCheckout({checkoutId: 'chk_4', actor: ACTOR}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LaneManagedApiError);
    expect(err).toMatchObject({code: 'unauthorized', status: 401});
  });

  it('supports hmac_sha256 request signing with default and custom headers', async () => {
    const mock = mockCheckout();
    const provider = baseProvider({
      authScheme: 'AUTH_SCHEME_HMAC_SHA256',
      auth: {headerName: 'x-acme-sig', timestampHeader: 'x-acme-ts', keyIdHeader: 'x-acme-kid'},
    });
    const rpc = processorClients(
      channelFor(provider, {
        auth: {type: 'hmac_sha256', keyId: 'kid_1', secret: 'hmac_secret_1'},
        fetchImpl: mock.fetch,
        now: () => 1_700_000_000_000,
      }),
    );
    await rpc.checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    expect(mock.sent[0]!.headers.get('x-acme-kid')).toBe('kid_1');
    expect(mock.sent[0]!.headers.get('x-acme-ts')).toBe('1700000000');
    expect(mock.sent[0]!.headers.get('x-acme-sig')).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(mock.sent[0]!.headers.get('authorization')).toBeNull();
  });

  it('supports mtls and none channels without application-level auth headers in createLanePayments', async () => {
    for (const scheme of ['AUTH_SCHEME_MTLS', 'AUTH_SCHEME_NONE'] as const) {
      const mock = mockCheckout();
      const provider = baseProvider({authScheme: scheme});
      const lane = createLanePayments({
        provider,
        auth: {type: scheme === 'AUTH_SCHEME_MTLS' ? 'mtls' : 'none'},
        resource: RESOURCE,
        fetchImpl: mock.fetch,
      });
      await lane.as({sub: 'buyer_1', clientId: 'agent_1'}).getCheckout('chk_1');
      expect(mock.sent[0]!.headers.get('authorization')).toBeNull();
      expect(mock.sent[0]!.headers.get('x-api-key')).toBeNull();
    }
  });

  it('rejects missing, mismatched, or malformed auth configurations without echoing secret values', () => {
    const basicProvider = baseProvider({authScheme: 'AUTH_SCHEME_BASIC'});
    const headerProvider = baseProvider({authScheme: 'AUTH_SCHEME_API_KEY_HEADER'});
    const oauthProvider = baseProvider({authScheme: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS'});
    const hmacProvider = baseProvider({authScheme: 'AUTH_SCHEME_HMAC_SHA256'});
    const mtlsProvider = baseProvider({authScheme: 'AUTH_SCHEME_MTLS'});

    const cases: Array<[Provider, ServiceAuthConfig | undefined, RegExp]> = [
      [LANE_PROCESSOR, undefined, /auth/],
      [LANE_PROCESSOR, {type: 'api_key_header', apiKey: SECRET}, /bearer_api_key/],
      [headerProvider, {type: 'bearer_api_key', apiKey: SECRET}, /api_key_header/],
      [basicProvider, {type: 'basic', username: `u:${SECRET}`, password: SECRET}, /username/],
      [basicProvider, {type: 'basic', username: 'user', password: ' '}, /password/],
      [oauthProvider, {type: 'oauth2_client_credentials', clientId: 'c', clientSecret: SECRET}, /tokenUrl/],
      [oauthProvider, {type: 'oauth2_client_credentials', clientId: 'c', clientSecret: SECRET, tokenUrl: 'http://insecure.example/token'}, /https/],
      [hmacProvider, {type: 'hmac_sha256', keyId: ' ', secret: SECRET}, /keyId/],
      [hmacProvider, {type: 'bearer_token', getToken: () => SECRET}, /incompatible/],
      [mtlsProvider, {type: 'bearer_api_key', apiKey: SECRET}, /mtls/],
    ];
    for (const [provider, auth, pattern] of cases) {
      let message = '';
      try {
        channelFor(provider, {auth});
      } catch (err) {
        expect(err).toBeInstanceOf(TypeError);
        message = (err as Error).message;
      }
      expect(message).toMatch(pattern);
      expect(message).not.toContain(SECRET);
    }
  });

  it('passes runConformance end-to-end against createCustomProcessor across all 7 authentication methods', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'auth-conf-m'}),
      generateLaneKeyPair({kid: 'auth-conf-w'}),
    ]);

    const oauthTokenUrl = 'https://auth.acme-processor.example/oauth/token';
    const scenarios: Array<{
      label: string;
      serverAuth: CustomProcessorAuthConfig;
      clientAuth?: ServiceAuthConfig;
      expectedUnauthStatus: 'passed' | 'unsupported';
      wrapFetch?: (inner: typeof fetch) => typeof fetch;
    }> = [
      {
        label: 'bearer_api_key',
        serverAuth: {type: 'bearer_api_key', apiKey: ['old_key', 'active_key']},
        clientAuth: {type: 'bearer_api_key', apiKey: 'active_key'},
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'api_key_header',
        serverAuth: {type: 'api_key_header', apiKey: 'hdr_key_1', headerName: 'x-processor-key'},
        clientAuth: {type: 'api_key_header', apiKey: 'hdr_key_1'},
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'basic',
        serverAuth: {type: 'basic', username: 'merchant_1', password: 'pw_secret_1'},
        clientAuth: {type: 'basic', username: 'merchant_1', password: 'pw_secret_1'},
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'oauth2_client_credentials',
        serverAuth: {type: 'oauth2_client_credentials', tokenUrl: oauthTokenUrl, scopes: ['proc:all'], verifyToken: (t) => t === 'issued_oauth_token'},
        clientAuth: {type: 'oauth2_client_credentials', clientId: 'cid', clientSecret: 'csec'},
        expectedUnauthStatus: 'passed',
        wrapFetch: (inner) =>
          (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url === oauthTokenUrl) {
              return Response.json({access_token: 'issued_oauth_token', expires_in: 300});
            }
            return inner(input, init);
          }) as typeof fetch,
      },
      {
        label: 'hmac_sha256',
        serverAuth: {type: 'hmac_sha256', secrets: {k1: 'hmac_secret_1'}, headerName: 'x-proc-sig', timestampHeader: 'x-proc-ts', keyIdHeader: 'x-proc-kid'},
        clientAuth: {type: 'hmac_sha256', keyId: 'k1', secret: 'hmac_secret_1'},
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'mtls',
        serverAuth: {type: 'mtls'},
        clientAuth: {type: 'mtls'},
        expectedUnauthStatus: 'unsupported',
      },
      {
        label: 'none',
        serverAuth: {type: 'none'},
        clientAuth: {type: 'none'},
        expectedUnauthStatus: 'unsupported',
      },
    ];

    for (const s of scenarios) {
      const server = await createCustomProcessor({
        auth: s.serverAuth,
        merchantPublicKey: merchantKey.publicKey as CryptoKey,
        walletPublicKey: walletKey.publicKey as CryptoKey,
      });
      const provider = defineProvider(server.providerJson);
      const report = await runConformance(provider, {
        auth: s.clientAuth,
        resource: RESOURCE,
        signingKeys: merchantKey,
        walletKey,
        fetchImpl: s.wrapFetch ? s.wrapFetch(server.fetch) : server.fetch,
      });
      expect(report.filter((c) => c.status === 'failed'), s.label).toEqual([]);
      expect(report.find((c) => c.name === 'unauthenticated')?.status, s.label).toBe(s.expectedUnauthStatus);
      expect(report.find((c) => c.name === 'processor.wallet_approval_and_charge')?.status, s.label).toBe('passed');
    }
  });
});
