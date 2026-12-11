import {AuthScheme} from '@getonlane/mcp-payments-proto/registry/v1';
import {describe, expect, it} from 'vitest';
import {createLanePayments} from '../client/create-lane-payments.js';
import {LANE_CLIENT_ID_HEADER, LANE_RESOURCE_HEADER, laneIntegrationHeaders} from './lane.js';
import {LANE_PROCESSOR, type Provider} from './providers.js';

const RESOURCE = new URL('https://reports.acme.example/mcp');
const CUSTOM_PROVIDER: Provider = {
  ...LANE_PROCESSOR,
  id: 'acme-pay',
  displayName: 'Acme Pay',
  baseUrl: 'https://pay.acme.example',
  authScheme: AuthScheme.NONE,
};

describe('optional Lane integration headers', () => {
  it('sends no Lane-specific headers to a non-Lane processor when lane config is omitted', () => {
    expect(laneIntegrationHeaders(CUSTOM_PROVIDER, RESOURCE)).toEqual({});
    expect(laneIntegrationHeaders(CUSTOM_PROVIDER, RESOURCE, {})).toEqual({});
    expect(laneIntegrationHeaders(CUSTOM_PROVIDER, RESOURCE, {clientId: '   '})).toEqual({});
  });

  it('functions without clientId on LANE_PROCESSOR and sends only x-lane-resource', () => {
    expect(laneIntegrationHeaders(LANE_PROCESSOR, RESOURCE)).toEqual({
      [LANE_RESOURCE_HEADER]: RESOURCE.href,
    });
    expect(laneIntegrationHeaders(LANE_PROCESSOR, RESOURCE, {clientId: undefined})).toEqual({
      [LANE_RESOURCE_HEADER]: RESOURCE.href,
    });
  });

  it('attaches x-lane-client-id and x-lane-resource when lane.clientId is supplied and refuses invalid values', () => {
    expect(
      laneIntegrationHeaders(LANE_PROCESSOR, RESOURCE, {clientId: ' mcpc_0123456789abcdef0123456789abcdef '}),
    ).toEqual({
      [LANE_CLIENT_ID_HEADER]: 'mcpc_0123456789abcdef0123456789abcdef',
      [LANE_RESOURCE_HEADER]: RESOURCE.href,
    });
    expect(laneIntegrationHeaders(CUSTOM_PROVIDER, RESOURCE, {clientId: 'mcpc_staging'})).toEqual({
      [LANE_CLIENT_ID_HEADER]: 'mcpc_staging',
      [LANE_RESOURCE_HEADER]: RESOURCE.href,
    });
    expect(() => laneIntegrationHeaders(LANE_PROCESSOR, RESOURCE, {clientId: 'bad#id'})).toThrow(TypeError);
    expect(() => laneIntegrationHeaders(LANE_PROCESSOR, RESOURCE, {clientId: 'has space'})).toThrow(TypeError);
  });

  it('omits Lane headers for third-party processors and makes lane.clientId optional in createLanePayments', async () => {
    const captured: Headers[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      captured.push(new Headers(init?.headers));
      return Response.json({code: 'not_found', message: 'not found'}, {status: 404});
    }) as typeof fetch;

    const thirdParty = createLanePayments({
      provider: CUSTOM_PROVIDER,
      resource: RESOURCE,
      fetchImpl,
    });
    await thirdParty.products.get('p_1');
    expect(captured[0]!.get(LANE_CLIENT_ID_HEADER)).toBeNull();
    expect(captured[0]!.get(LANE_RESOURCE_HEADER)).toBeNull();

    const laneNoClientId = createLanePayments({
      auth: {type: 'bearer_api_key', apiKey: 'lane_org_sk_test_123'},
      resource: RESOURCE,
      fetchImpl,
    });
    await laneNoClientId.products.get('p_1');
    expect(captured[1]!.get(LANE_CLIENT_ID_HEADER)).toBeNull();
    expect(captured[1]!.get(LANE_RESOURCE_HEADER)).toBe(RESOURCE.href);

    const laneWithClientId = createLanePayments({
      auth: {type: 'bearer_api_key', apiKey: 'lane_org_sk_test_123'},
      resource: RESOURCE,
      lane: {clientId: 'mcpc_0123456789abcdef0123456789abcdef'},
      fetchImpl,
    });
    await laneWithClientId.products.get('p_1');
    expect(captured[2]!.get(LANE_CLIENT_ID_HEADER)).toBe('mcpc_0123456789abcdef0123456789abcdef');
    expect(captured[2]!.get(LANE_RESOURCE_HEADER)).toBe(RESOURCE.href);
  });
});
