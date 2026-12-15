import {describe, expect, it} from 'vitest';
import {createLanePayments} from '../index.js';
import {generateLaneKeyPair} from '../signing.js';
import {merchantConfigFrom} from './merchant.js';

const RESOURCE = new URL('https://shop.example/mcp');
const SECOND = new URL('https://shop.example/v2/mcp');
const JWKS = new URL('https://shop.example/.well-known/keys.json');

describe('merchantConfigFrom reads the flat resource, resources, merchantId and signingJwksUri', () => {
  it('puts resource first, adds each other resource once, and trims merchantId', () => {
    const merchant = merchantConfigFrom({resource: RESOURCE, resources: [SECOND, new URL(RESOURCE.href)], merchantId: ' mch_1 ', signingJwksUri: JWKS});
    expect(merchant.resource.href).toBe(RESOURCE.href);
    expect(merchant.resources.map((r) => r.href)).toEqual([RESOURCE.href, SECOND.href]);
    expect(merchant.merchantId).toBe('mch_1');
    expect(merchant.signingJwksUri?.href).toBe(JWKS.href);
  });

  it('takes resources alone and answers its first entry as the resource', () => {
    expect(merchantConfigFrom({resources: [SECOND, RESOURCE]}).resource.href).toBe(SECOND.href);
  });

  it('refuses a config that names no resource', () => {
    expect(() => merchantConfigFrom({})).toThrow(/resource/);
    expect(() => merchantConfigFrom({resources: []})).toThrow(/resource/);
  });

  it('refuses a resource that is not a URL', () => {
    expect(() => merchantConfigFrom({resource: RESOURCE.href as unknown as URL})).toThrow(TypeError);
  });

  it('takes the default resource only for a config that names none', () => {
    expect(merchantConfigFrom({}, SECOND).resources.map((r) => r.href)).toEqual([SECOND.href]);
    expect(merchantConfigFrom({resources: []}, SECOND).resource.href).toBe(SECOND.href);
    expect(merchantConfigFrom({resource: RESOURCE}, SECOND).resources.map((r) => r.href)).toEqual([RESOURCE.href]);
  });
});

describe('createLanePayments takes the merchant fields flat', () => {
  it('serves every listed resource and refuses signingJwksUri without signingKeys', async () => {
    expect(() => createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', resource: RESOURCE, signingJwksUri: JWKS})).toThrow(/signingJwksUri.*signingKeys/);
    const signingKeys = await generateLaneKeyPair();
    const lane = createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', resources: [RESOURCE, SECOND], signingJwksUri: JWKS, signingKeys});
    expect(lane.merchant.resources.map((r) => r.href)).toEqual([RESOURCE.href, SECOND.href]);
    expect(() => createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', signingKeys})).toThrow(/signingKeys.*resource/);
  });

  it('defaults to the sandbox resource of the provider when the config names no resource', () => {
    expect(createLanePayments().merchant.resource.href).toBe('https://pay.getonlane.com/sandbox/mcp');
  });
});
