import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fromJson, toJson} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {API_VERSION, API_VERSION_HEADER} from '../definitions.js';
import {AuthScheme, Protocol, ProviderRegistrySchema, Role} from '@getonlane/mcp-payments-proto/registry/v1';
import {defineProviderRegistry, LANE_PROCESSOR, LANE_WALLET} from './providers.js';
import {PROCESSOR_SERVICES} from './services.js';

const file = JSON.parse(readFileSync(join(__dirname, '../providers.json'), 'utf8')) as unknown;

describe('the provider registry file', () => {
  it('parses with the generated ProviderRegistry schema, which refuses an unknown field, and holds its canonical JSON', () => {
    const registry = fromJson(ProviderRegistrySchema, file as never);
    expect(toJson(ProviderRegistrySchema, registry)).toEqual(file);
    expect(() => fromJson(ProviderRegistrySchema, {providers: [{id: 'x', hostname: 'y'}]})).toThrow(/hostname/);
  });

  it('names each pair of role and id once, and each processor service by a service of the contract', () => {
    const PROVIDERS = defineProviderRegistry(file as object);
    expect(new Set(PROVIDERS.map((p) => `${p.role}:${p.id}`)).size).toBe(PROVIDERS.length);
    const known = new Set(Object.values(PROCESSOR_SERVICES).map((s) => s.typeName));
    expect(PROVIDERS.flatMap((p) => p.processor?.services ?? []).filter((s) => !known.has(s))).toEqual([]);
  });

  it('holds Lane as a processor and as a wallet, with the version and the header of this SDK', () => {
    expect(LANE_PROCESSOR).toMatchObject({
      id: 'lane',
      displayName: 'Lane Pay',
      role: Role.PROCESSOR,
      baseUrl: 'https://pay.getonlane.com',
      protocol: Protocol.CONNECT,
      authScheme: AuthScheme.BEARER_API_KEY,
      apiVersion: API_VERSION,
      apiVersionHeader: API_VERSION_HEADER,
      keys: {
        issuer: 'https://pay.getonlane.com/.well-known/lane-processor.json',
        jwksUrl: 'https://pay.getonlane.com/.well-known/jwks.json',
        merchantJwksUrl: 'https://id.getonlane.com/merchants/{merchant_id}/.well-known/jwks.json',
      },
      processor: {
        hostedCheckoutUrl: 'https://checkout.getonlane.com/ap2',
        services: ['mcp_payments.processor.v1.CartService', 'mcp_payments.processor.v1.CatalogService'],
      },
    });
    expect(LANE_WALLET).toMatchObject({
      id: 'lane',
      role: Role.WALLET,
      baseUrl: '',
      keys: {issuer: 'https://id.getonlane.com', jwksUrl: 'https://id.getonlane.com/.well-known/jwks.json'},
      wallet: {approvalMcpTool: 'lane_wallet.approve_checkout'},
    });
    expect(Object.isFrozen(LANE_PROCESSOR) && Object.isFrozen(LANE_WALLET)).toBe(true);
  });
});
