import {createHash, createHmac} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {CheckoutService} from '@getonlane/mcp-payments-proto/processor/v1';
import {API_VERSION} from '../definitions.js';
import {createLanePayments, defineProvider, generateLaneKeyPair, LANE_PROCESSOR, type Provider, type RequestHeaders} from '../index.js';
import {runConformance} from '../conformance.js';
import {channelFor, processorClients} from './connect.js';
import {createCustomProcessor, type CustomProcessorAuthConfig} from '../../../../examples/custom-processor/src/server.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const ACTOR = {type: {case: 'merchant' as const, value: {}}};
const RESOURCE = new URL('https://shop.auth-test.example/mcp');
const SECRET = 'super-secret-value-never-echo';

const baseProvider = (overrides: Record<string, unknown> = {}): Provider =>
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

describe('apiKey and custom headers (channelFor + createLanePayments)', () => {
  it('attaches bearer apiKey and static headers, skipping undefined entries and letting headers override authorization', async () => {
    const mock = mockCheckout();
    const lane = createLanePayments({
      provider: baseProvider(),
      apiKey: '  sk_test_123  ',
      headers: {
        'x-lane-client-id': 'mcpc_server_a',
        'x-optional': undefined,
      },
      resource: RESOURCE,
      fetchImpl: mock.fetch,
    });
    await lane.as({sub: 'buyer_1', clientResource: 'https://claude.ai'}).getCheckout('chk_1');
    expect(mock.sent[0]!.headers.get('authorization')).toBe('Bearer sk_test_123');
    expect(mock.sent[0]!.headers.get('x-lane-client-id')).toBe('mcpc_server_a');
    expect(mock.sent[0]!.headers.get('x-optional')).toBeNull();

    const overrideMock = mockCheckout();
    await processorClients(
      channelFor(baseProvider(), {
        apiKey: 'sk_ignored',
        headers: {authorization: 'Basic YTpz', 'x-api-key': 'ak_custom'},
        fetchImpl: overrideMock.fetch,
      }),
    ).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    expect(overrideMock.sent[0]!.headers.get('authorization')).toBe('Basic YTpz');
    expect(overrideMock.sent[0]!.headers.get('x-api-key')).toBe('ak_custom');
  });

  it('supports dynamic per-request headers functions with optional request context (rotating tokens and HMAC)', async () => {
    const mock = mockCheckout();
    let count = 0;
    const rpc = processorClients(
      channelFor(baseProvider(), {
        headers: async () => ({authorization: `Bearer tok_${++count}`}),
        fetchImpl: mock.fetch,
      }),
    );
    await rpc.checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    await rpc.checkout.getCheckout({checkoutId: 'chk_2', actor: ACTOR});
    expect(mock.sent.map((s) => s.headers.get('authorization'))).toEqual(['Bearer tok_1', 'Bearer tok_2']);

    const hmacMock = mockCheckout();
    const hmacRpc = processorClients(
      channelFor(baseProvider(), {
        headers: ({path, body}) => {
          const ts = '1700000000';
          const hash = createHash('sha256').update(body).digest('hex');
          const sig = `v1=${createHmac('sha256', 'hmac_secret_1').update(`${ts}\n${path}\n${hash}`).digest('hex')}`;
          return {'x-acme-kid': 'kid_1', 'x-acme-ts': ts, 'x-acme-sig': sig};
        },
        fetchImpl: hmacMock.fetch,
      }),
    );
    await hmacRpc.checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    expect(hmacMock.sent[0]!.headers.get('x-acme-kid')).toBe('kid_1');
    expect(hmacMock.sent[0]!.headers.get('x-acme-ts')).toBe('1700000000');
    expect(hmacMock.sent[0]!.headers.get('x-acme-sig')).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(hmacMock.sent[0]!.headers.get('authorization')).toBeNull();
  });

  it('works with neither apiKey nor headers regardless of provider.authScheme', async () => {
    const mock = mockCheckout();
    const lane = createLanePayments({
      provider: baseProvider(),
      resource: RESOURCE,
      fetchImpl: mock.fetch,
    });
    await lane.as({sub: 'buyer_1'}).getCheckout('chk_1');
    expect(mock.sent[0]!.headers.get('authorization')).toBeNull();
    expect(mock.sent[0]!.headers.get('x-lane-client-id')).toBeNull();
    expect(mock.sent[0]!.headers.get('x-lane-resource')).toBeNull();
  });

  it('rejects malformed apiKey or header names/values without echoing secrets', () => {
    const cases: Array<[{apiKey?: unknown; headers?: unknown}, RegExp]> = [
      [{apiKey: ''}, /apiKey/],
      [{apiKey: '   '}, /apiKey/],
      [{headers: 'bad'}, /headers/],
      [{headers: []}, /headers/],
      [{headers: {'bad header': SECRET}}, /invalid HTTP header name/],
      [{headers: {'x-secret': `${SECRET}\r\ninjected: 1`}}, /single-line string/],
    ];
    for (const [opts, pattern] of cases) {
      let message = '';
      try {
        channelFor(LANE_PROCESSOR, opts as never);
      } catch (err) {
        expect(err).toBeInstanceOf(TypeError);
        message = (err as Error).message;
      }
      expect(message).toMatch(pattern);
      expect(message).not.toContain(SECRET);
    }
  });

  it('passes runConformance end-to-end against createCustomProcessor across all 7 server auth modes using apiKey and headers', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'auth-conf-m'}),
      generateLaneKeyPair({kid: 'auth-conf-w'}),
    ]);

    const oauthTokenUrl = 'https://auth.acme-processor.example/oauth/token';
    const scenarios: Array<{
      label: string;
      serverAuth: CustomProcessorAuthConfig;
      client: {apiKey?: string; headers?: RequestHeaders};
      expectedUnauthStatus: 'passed' | 'unsupported';
    }> = [
      {
        label: 'bearer_api_key',
        serverAuth: {type: 'bearer_api_key', apiKey: ['old_key', 'active_key']},
        client: {apiKey: 'active_key'},
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'api_key_header',
        serverAuth: {type: 'api_key_header', apiKey: 'hdr_key_1', headerName: 'x-processor-key'},
        client: {headers: {'x-processor-key': 'hdr_key_1'}},
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'basic',
        serverAuth: {type: 'basic', username: 'merchant_1', password: 'pw_secret_1'},
        client: {
          headers: {authorization: `Basic ${Buffer.from('merchant_1:pw_secret_1', 'utf8').toString('base64')}`},
        },
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'oauth2_client_credentials',
        serverAuth: {type: 'oauth2_client_credentials', tokenUrl: oauthTokenUrl, scopes: ['proc:all'], verifyToken: (t) => t === 'issued_oauth_token'},
        client: {headers: async () => ({authorization: 'Bearer issued_oauth_token'})},
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'hmac_sha256',
        serverAuth: {type: 'hmac_sha256', secrets: {k1: 'hmac_secret_1'}, headerName: 'x-proc-sig', timestampHeader: 'x-proc-ts', keyIdHeader: 'x-proc-kid'},
        client: {
          headers: ({path, body}) => {
            const ts = String(Math.floor(Date.now() / 1000));
            const hash = createHash('sha256').update(body).digest('hex');
            const sig = `v1=${createHmac('sha256', 'hmac_secret_1').update(`${ts}\n${path}\n${hash}`).digest('hex')}`;
            return {'x-proc-kid': 'k1', 'x-proc-ts': ts, 'x-proc-sig': sig};
          },
        },
        expectedUnauthStatus: 'passed',
      },
      {
        label: 'mtls',
        serverAuth: {type: 'mtls'},
        client: {},
        expectedUnauthStatus: 'unsupported',
      },
      {
        label: 'none',
        serverAuth: {type: 'none'},
        client: {},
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
        ...s.client,
        resource: RESOURCE,
        signingKeys: merchantKey,
        walletKey,
        fetchImpl: server.fetch,
      });
      expect(report.filter((c) => c.status === 'failed'), s.label).toEqual([]);
      expect(report.find((c) => c.name === 'unauthenticated')?.status, s.label).toBe(s.expectedUnauthStatus);
      expect(report.find((c) => c.name === 'processor.wallet_approval_and_charge')?.status, s.label).toBe('passed');
    }
  });
});
