import {createHash, createHmac} from 'node:crypto';
import {afterEach, describe, expect, it} from 'vitest';
import {CheckoutService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {API_VERSION} from '../definitions.js';
import {createLanePayments} from '../index.js';
import {defineProvider, LANE_PROCESSOR, type Provider, type RequestHeaders} from '../providers.js';
import {generateLaneKeyPair} from '../signing.js';
import {runConformance} from '../conformance.js';
import {encodeBasicAuth, resolveEnvCredentials} from './auth.js';
import {channelFor, processorClients} from './connect.js';
import {createCustomProcessor, type CustomProcessorAuthConfig} from '../../../../examples/custom-processor/src/server.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const ACTOR = {type: {case: 'merchant' as const, value: {}}};
const RESOURCE = new URL('https://shop.auth-test.example/mcp');
const SECRET = 'mcps_test_super-secret-value-never-echo';

const baseProvider = (overrides: Record<string, unknown> = {}): Provider =>
  defineProvider({
    id: 'auth-test',
    displayName: 'Auth Test Processor',
    role: 'ROLE_PROCESSOR',
    baseUrl: 'https://pay.auth-test.example',
    protocol: 'PROTOCOL_CONNECT',
    authScheme: 'AUTH_SCHEME_BASIC',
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

describe('clientId + clientSecret, env resolution, and custom headers (channelFor + createLanePayments)', () => {
  const prevClientId = process.env.LANE_CLIENT_ID;
  const prevClientSecret = process.env.LANE_CLIENT_SECRET;

  afterEach(() => {
    if (prevClientId === undefined) delete process.env.LANE_CLIENT_ID;
    else process.env.LANE_CLIENT_ID = prevClientId;
    if (prevClientSecret === undefined) delete process.env.LANE_CLIENT_SECRET;
    else process.env.LANE_CLIENT_SECRET = prevClientSecret;
  });

  it('attaches Basic clientId:clientSecret and static headers, skipping undefined entries and letting headers override authorization', async () => {
    const mock = mockCheckout();
    const lane = createLanePayments({
      provider: baseProvider(),
      clientId: '  mcpc_server_a  ',
      clientSecret: '  mcps_test_123  ',
      headers: {
        'x-custom-trace': 'trace_1',
        'x-optional': undefined,
      },
      resource: RESOURCE,
      fetchImpl: mock.fetch,
    });
    await lane.as({sub: 'buyer_1', clientResource: 'https://claude.ai'}).getCheckout('chk_1');
    expect(mock.sent[0]!.headers.get('authorization')).toBe(encodeBasicAuth('mcpc_server_a', 'mcps_test_123'));
    expect(mock.sent[0]!.headers.get('x-custom-trace')).toBe('trace_1');
    expect(mock.sent[0]!.headers.get('x-optional')).toBeNull();

    const overrideMock = mockCheckout();
    await processorClients(
      channelFor(baseProvider(), {
        clientId: 'mcpc_ignored',
        clientSecret: 'mcps_ignored',
        headers: {authorization: 'Bearer custom_tok', 'x-api-key': 'ak_custom'},
        fetchImpl: overrideMock.fetch,
      }),
    ).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    expect(overrideMock.sent[0]!.headers.get('authorization')).toBe('Bearer custom_tok');
    expect(overrideMock.sent[0]!.headers.get('x-api-key')).toBe('ak_custom');
  });

  it('automatically reads LANE_CLIENT_ID and LANE_CLIENT_SECRET from process.env and lets explicit config override them', async () => {
    process.env.LANE_CLIENT_ID = 'mcpc_from_env';
    process.env.LANE_CLIENT_SECRET = 'mcps_test_from_env';

    const envMock = mockCheckout();
    const fromEnv = createLanePayments({
      provider: baseProvider(),
      resource: RESOURCE,
      fetchImpl: envMock.fetch,
    });
    await fromEnv.as({sub: 'buyer_1'}).getCheckout('chk_1');
    expect(envMock.sent[0]!.headers.get('authorization')).toBe(encodeBasicAuth('mcpc_from_env', 'mcps_test_from_env'));

    const overrideMock = mockCheckout();
    const overridden = createLanePayments({
      provider: baseProvider(),
      clientId: 'mcpc_explicit',
      clientSecret: 'mcps_test_explicit',
      resource: RESOURCE,
      fetchImpl: overrideMock.fetch,
    });
    await overridden.as({sub: 'buyer_1'}).getCheckout('chk_1');
    expect(overrideMock.sent[0]!.headers.get('authorization')).toBe(encodeBasicAuth('mcpc_explicit', 'mcps_test_explicit'));

    const mixedMock = mockCheckout();
    const mixed = createLanePayments({
      provider: baseProvider(),
      clientId: 'mcpc_override_id',
      resource: RESOURCE,
      fetchImpl: mixedMock.fetch,
    });
    await mixed.as({sub: 'buyer_1'}).getCheckout('chk_1');
    expect(mixedMock.sent[0]!.headers.get('authorization')).toBe(encodeBasicAuth('mcpc_override_id', 'mcps_test_from_env'));
  });

  it('fails closed when only one of LANE_CLIENT_ID or LANE_CLIENT_SECRET is configured', () => {
    process.env.LANE_CLIENT_ID = 'mcpc_only_id';
    delete process.env.LANE_CLIENT_SECRET;
    expect(() => createLanePayments({provider: baseProvider(), resource: RESOURCE})).toThrow(/LANE_CLIENT_ID and LANE_CLIENT_SECRET/);

    delete process.env.LANE_CLIENT_ID;
    process.env.LANE_CLIENT_SECRET = SECRET;
    let message = '';
    try {
      createLanePayments({provider: baseProvider(), resource: RESOURCE});
    } catch (err) {
      expect(err).toBeInstanceOf(TypeError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/clientId and clientSecret/);
    expect(message).not.toContain(SECRET);
    expect(resolveEnvCredentials({}, null)).toEqual({});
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

  it('populates x-lane-resource automatically when resource is configured and omits it when resource is omitted for sandbox defaults', async () => {
    delete process.env.LANE_CLIENT_ID;
    delete process.env.LANE_CLIENT_SECRET;
    const mock = mockCheckout();
    const lane = createLanePayments({
      provider: baseProvider(),
      resource: RESOURCE,
      fetchImpl: mock.fetch,
    });
    await lane.as({sub: 'buyer_1'}).getCheckout('chk_1');
    expect(mock.sent[0]!.headers.get('authorization')).toBeNull();
    expect(mock.sent[0]!.headers.get('x-lane-client-id')).toBeNull();
    expect(mock.sent[0]!.headers.get('x-lane-resource')).toBe(RESOURCE.href);

    const sandboxMock = mockCheckout();
    const sandboxLane = createLanePayments({
      provider: baseProvider(),
      clientId: 'mcpc_sandbox_default',
      clientSecret: 'mcps_test_sandbox_default',
      fetchImpl: sandboxMock.fetch,
    });
    await sandboxLane.as({sub: 'buyer_1'}).getCheckout('chk_1');
    expect(sandboxMock.sent[0]!.headers.get('authorization')).toBe(
      encodeBasicAuth('mcpc_sandbox_default', 'mcps_test_sandbox_default'),
    );
    expect(sandboxMock.sent[0]!.headers.get('x-lane-resource')).toBeNull();
    expect(sandboxLane.merchant.resource.href).toBe('https://pay.auth-test.example/sandbox/mcp');
  });

  it('rejects malformed clientId, clientSecret, or header names/values without echoing secrets', () => {
    const cases: Array<[{clientId?: unknown; clientSecret?: unknown; headers?: unknown}, RegExp]> = [
      [{clientId: '', clientSecret: SECRET}, /clientId/],
      [{clientId: '   ', clientSecret: SECRET}, /clientId/],
      [{clientId: 'mcpc:colon', clientSecret: SECRET}, /clientId/],
      [{clientId: 'mcpc_ok', clientSecret: ''}, /clientSecret/],
      [{clientId: 'mcpc_ok', clientSecret: '   '}, /clientSecret/],
      [{clientId: 'mcpc_ok', clientSecret: `${SECRET}\r\n`}, /single-line string/],
      [{clientId: 'mcpc_only'}, /clientId and clientSecret/],
      [{clientSecret: SECRET}, /clientId and clientSecret/],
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

  it('passes runConformance end-to-end against createCustomProcessor across all 7 server auth modes using clientId/clientSecret and headers', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'auth-conf-m'}),
      generateLaneKeyPair({kid: 'auth-conf-w'}),
    ]);

    const oauthTokenUrl = 'https://auth.acme-processor.example/oauth/token';
    const scenarios: Array<{
      label: string;
      serverAuth: CustomProcessorAuthConfig;
      client: {clientId?: string; clientSecret?: string; headers?: RequestHeaders};
      expectedUnauthStatus: 'passed' | 'unsupported';
    }> = [
      {
        label: 'bearer_api_key',
        serverAuth: {type: 'bearer_api_key', apiKey: ['old_key', 'active_key']},
        client: {headers: {authorization: 'Bearer active_key'}},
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
        serverAuth: {type: 'basic', username: 'mcpc_merchant_1', password: 'mcps_test_secret_1'},
        client: {clientId: 'mcpc_merchant_1', clientSecret: 'mcps_test_secret_1'},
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
      expect(report.find((c) => c.name === 'processor.session_round_trip')?.status, s.label).toBe('passed');
    }
  });
});
