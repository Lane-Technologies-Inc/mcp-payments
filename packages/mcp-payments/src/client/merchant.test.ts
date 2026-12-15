import {describe, expect, it} from 'vitest';
import {createLanePayments, generateLaneKeyPair} from '../index.js';
import {MerchantConfig} from './merchant.js';
import {merchantConfigFrom} from './merchant.js';

const RESOURCE = new URL('https://shop.example/mcp');
const JWKS = new URL('https://shop.example/.well-known/keys.json');

describe('merchantConfigFrom with a MerchantConfig instance', () => {
  it('refuses a top-level merchantId that differs from the instance, or that the instance lacks', () => {
    expect(() => merchantConfigFrom({merchant: MerchantConfig.create({resource: RESOURCE}), merchantId: 'mer_1'})).toThrow(RangeError);
    expect(() => merchantConfigFrom({merchant: MerchantConfig.create({resource: RESOURCE, merchantId: 'mer_1'}), merchantId: 'mer_2'})).toThrow(
      /config\.merchantId/,
    );
  });

  it('refuses a top-level signingJwksUri that differs from the instance, or that the instance lacks', () => {
    expect(() => merchantConfigFrom({merchant: MerchantConfig.create({resource: RESOURCE}), signingJwksUri: JWKS})).toThrow(RangeError);
    expect(() =>
      merchantConfigFrom({merchant: MerchantConfig.create({resource: RESOURCE, signingJwksUri: JWKS}), signingJwksUri: new URL('https://shop.example/other.json')}),
    ).toThrow(/config\.signingJwksUri/);
  });

  it('accepts top-level values that equal the instance and answers the instance', () => {
    const merchant = MerchantConfig.create({resource: RESOURCE, merchantId: 'mer_1', signingJwksUri: JWKS});
    expect(merchantConfigFrom({merchant, merchantId: ' mer_1 ', signingJwksUri: new URL(JWKS.href), resource: RESOURCE})).toBe(merchant);
  });

  it('refuses signingJwksUri without signingKeys in createLanePayments for the instance form too', async () => {
    const merchant = MerchantConfig.create({resource: RESOURCE, signingJwksUri: JWKS});
    expect(() => createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', merchant})).toThrow(/signingJwksUri.*signingKeys/);
    expect(() => createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', merchant: MerchantConfig.create({resource: RESOURCE}), signingJwksUri: JWKS})).toThrow(RangeError);
    const signingKeys = await generateLaneKeyPair();
    expect(() => createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', merchant, signingJwksUri: JWKS, signingKeys})).not.toThrow();
    expect(() => createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', signingKeys})).toThrow(/signingKeys.*resource/);
  });

  it('allows omitting resource in createLanePayments and defaults to the provider sandbox resource', () => {
    const lane = createLanePayments();
    expect(lane.merchant.resource.href).toBe('https://pay.getonlane.com/sandbox/mcp');
  });
});
