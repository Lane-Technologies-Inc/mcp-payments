import {describe, expect, it} from 'vitest';
import {createLanePayments, type JsonValue, type LanePaymentsConfig} from '../index.js';
import {AP2Mandate, defineMandateExtension, type AP2MandateBaseInit} from '../ap2.js';
import {generateLaneKeyPair, type SignerConfig} from '../signing.js';
import {webCryptoHook} from '../../fixtures/signer-hook.fixture.js';

const RESOURCE = new URL('https://shop.warranty.example/mcp');

const loyalty = defineMandateExtension<{tier: 'gold' | 'platinum'}>({
  namespace: 'acme.loyalty/v1',
  parse: (raw: JsonValue) => {
    const tier = (raw as {tier?: unknown})?.tier;
    if (tier !== 'gold' && tier !== 'platinum') throw new TypeError('invalid tier');
    return {tier};
  },
});

class WarrantyMandate extends AP2Mandate<'warranty'> {
  static override readonly extensionDefinitions = [loyalty];
  get kind() {
    return 'warranty' as const;
  }
  get jwtType() {
    return 'acme+warranty+jwt';
  }
  get vct() {
    return 'acme.warranty.1';
  }
  readonly checkout_id: string;
  readonly months: number;
  constructor(init: AP2MandateBaseInit & {checkout_id: string; months: number}) {
    super({...init, checkoutId: init.checkoutId ?? init.checkout_id});
    this.checkout_id = init.checkout_id;
    this.months = init.months;
  }
}

const warranty = (tier = 'platinum') =>
  new WarrantyMandate({
    id: 'war_1',
    iss: RESOURCE.href,
    exp: Math.floor(Date.now() / 1000) + 3600,
    checkout_id: 'chk_1',
    months: 24,
    extensions: {'acme.loyalty/v1': {tier}},
  });

function noNetwork() {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input instanceof Request ? input.url : input));
    throw new Error('a unit test makes no network request');
  }) as typeof fetch;
  return {urls, fetchImpl};
}

const lane = (config: Partial<LanePaymentsConfig>, fetchImpl = noNetwork().fetchImpl) =>
  createLanePayments({clientId: 'mcpc_sign', clientSecret: 'mcps_test_sign', resource: RESOURCE, fetchImpl, ...config});

describe('lane.signMandate signs a merchant mandate with the configured way to sign', () => {
  it('signs a mandate extension with signingKeys, keeps the JWS and answers the record', async () => {
    const key = await generateLaneKeyPair({kid: 'war-local'});
    const mandate = warranty();
    const record = await lane({signingKeys: key}).signMandate(mandate);
    expect(record).toMatchObject({id: 'war_1', kind: 'warranty', checkoutId: 'chk_1', jws: mandate.jws});
    const verified = await AP2Mandate.verify(record.jws!, key.publicKey, 'acme+warranty+jwt');
    expect(verified).toMatchObject({kid: 'war-local', alg: 'ES256', claims: {vct: 'acme.warranty.1', months: 24}});
    expect(mandate.getExtension(loyalty)).toEqual({tier: 'platinum'});
  });

  it('signs a mandate extension through the signing hook, which receives the signing input', async () => {
    const key = await generateLaneKeyPair({kid: 'war-hook'});
    const hook = webCryptoHook(key);
    const record = await lane({signer: hook}).signMandate(warranty());
    expect(new TextDecoder().decode(hook.seen[0])).toBe(record.jws!.split('.').slice(0, 2).join('.'));
    expect((await AP2Mandate.verify(record.jws!, key.publicKey, 'acme+warranty+jwt')).kid).toBe('war-hook');
  });

  it('refuses an extension that its definition does not parse, and calls no hook', async () => {
    const hook = webCryptoHook(await generateLaneKeyPair());
    await expect(lane({signer: hook}).signMandate(warranty('bronze'))).rejects.toThrow(/invalid tier/);
    expect(hook.seen).toEqual([]);
  });

  it("refuses a merchant mandate kind with Lane's signer before any request", async () => {
    const net = noNetwork();
    await expect(lane({}, net.fetchImpl).signMandate(warranty())).rejects.toThrow(TypeError);
    expect(net.urls).toEqual([]);
  });

  it('gives AP2Mandate no sign method, so no public parameter takes a signer', () => {
    expect(Object.getOwnPropertyNames(AP2Mandate.prototype)).not.toContain('sign');
  });
});

describe('createLanePayments takes one way to sign', () => {
  it('refuses signingKeys together with a signer', async () => {
    const key = await generateLaneKeyPair();
    expect(() => lane({signingKeys: key, signer: webCryptoHook(key)})).toThrow(/`signingKeys` and `signer`/);
  });

  it.each([
    ['no sign function', {sign: undefined}, /signer\.sign/],
    ['an algorithm outside the allowlist', {alg: 'HS256'}, /signer\.alg/],
    ['an empty key id', {kid: ''}, /signer\.kid/],
    ['a JWKS URL that is not https', {signingJwksUri: new URL('http://shop.example/jwks.json')}, /signer\.signingJwksUri/],
  ] as const)('refuses a signing hook with %s at construction', async (_case, patch, message) => {
    const net = noNetwork();
    const hook = {...webCryptoHook(await generateLaneKeyPair()), ...patch} as unknown as SignerConfig;
    expect(() => lane({signer: hook}, net.fetchImpl)).toThrow(message);
    expect(net.urls).toEqual([]);
  });

  it('refuses a top-level signingJwksUri with a signing hook', async () => {
    const hook = webCryptoHook(await generateLaneKeyPair());
    expect(() => lane({signer: hook, signingJwksUri: new URL('https://shop.example/jwks.json')})).toThrow(/signingJwksUri/);
  });

  it('publishes the JWKS URL of the hook in the AP2 capability', async () => {
    const hook = webCryptoHook(await generateLaneKeyPair(), {signingJwksUri: new URL('https://keys.shop.example/sig.json')});
    expect(lane({signer: hook}).capability()).toMatchObject({signing_mode: 'self_managed', signing_jwks_uri: 'https://keys.shop.example/sig.json'});
  });
});
