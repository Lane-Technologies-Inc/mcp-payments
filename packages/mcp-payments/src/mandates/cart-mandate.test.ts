import {describe, expect, it} from 'vitest';
import {defineProduct, FixedPrice, generateLaneKeyPair, RecurringPrice, VariablePrice, type CartLinePrice, type CartMandateProduct} from '../index.js';
import {Cart} from '../catalog/cart.js';
import {CartMandate, computeCartHash, decodeCartMandateJws, verifyCartMandateIntegrity, verifyCartMandateJws} from './cart-mandate.js';
import {signJws} from './mandate.js';

const base = {
  resource: 'https://shop.example/mcp',
  checkoutId: 'chk_1',
  sessionOwner: 'usr_1',
  toolCall: {tool_name: 'buy', args_hash: 'sha256:args'},
  products: [],
  maximumTotalCents: 500,
  acceptedProcessors: ['https://pay.lane.test'],
};

describe('CartMandate.requested_buyer_fields', () => {
  it('commits the requested buyer fields into cart_hash, ignoring order and repeats', () => {
    const none = computeCartHash(base);
    const fields = computeCartHash({...base, requestedBuyerFields: ['shipping_address', 'email']});
    expect(fields).not.toBe(none);
    expect(computeCartHash({...base, requestedBuyerFields: ['email', 'shipping_address', 'email']})).toBe(fields);
    expect(computeCartHash({...base, requestedBuyerFields: []})).toBe(none);
  });

  it('keeps each requested field once and omits an empty list', () => {
    const init = {
      iss: 'https://shop.example/mcp',
      sub: 'usr_1',
      jti: 'cm_1',
      iat: 1,
      exp: 2,
      checkout_id: 'chk_1',
      cart_hash: 'sha256:x',
      tool_call: base.toolCall,
      products: [],
      maximum_total_cents: 500,
      currency: 'USD' as const,
      accepted_processors: base.acceptedProcessors,
    };
    expect(new CartMandate({...init, requested_buyer_fields: ['email', 'email', 'phone']}).requested_buyer_fields).toEqual([
      'email',
      'phone',
    ]);
    expect(new CartMandate({...init, requested_buyer_fields: []}).toJwtClaims()).not.toHaveProperty('requested_buyer_fields');
  });
});

describe('a cart mandate holds price class instances on every path', () => {
  const terms = 'Billed per task';
  const fixed = new FixedPrice({amount_cents: 1000});
  const prices: CartLinePrice[] = [
    fixed,
    new VariablePrice({billing_terms: terms, quote_cents: 200}),
    new VariablePrice({billing_terms: terms}),
    new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 1200}),
    new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY'}),
  ];
  const product = defineProduct({id: 'p', title: 'P'});
  const lines = prices.map((price) => Cart.line(product, {price}));
  const init = (products: readonly CartMandateProduct[]) => ({
    iss: 'https://shop.example/mcp',
    sub: 'usr_1',
    jti: 'cm_1',
    iat: 1_790_000_000,
    exp: 1_790_000_600,
    checkout_id: 'chk_1',
    cart_hash: computeCartHash({...base, products, maximumTotalCents: 1000 + 200 + 1200 + 300}),
    tool_call: base.toolCall,
    products,
    maximum_total_cents: 1000 + 200 + 1200 + 300,
    currency: 'USD' as const,
    accepted_processors: base.acceptedProcessors,
  });
  const kinds = [FixedPrice, VariablePrice, VariablePrice, RecurringPrice, RecurringPrice];

  it('rebuilds a plain price that the constructor gets', () => {
    const plain = JSON.parse(JSON.stringify(lines)) as CartMandateProduct[];
    const cart = new CartMandate(init(plain));
    cart.products.forEach((line, i) => expect(line.price).toBeInstanceOf(kinds[i]));
    expect(cart.dueNowCents).toBe(1000 + 0 + 0 + 300 + 300);
  });

  it('signs, decodes and verifies to byte-identical claims and the same cart_hash for each price type', async () => {
    const keys = await generateLaneKeyPair();
    const signed = new CartMandate(init(lines));
    const jws = await signJws(keys, CartMandate.from(signed));
    const payload = Buffer.from(jws.split('.')[1]!, 'base64url').toString('utf8');
    for (const decoded of [decodeCartMandateJws(jws), await verifyCartMandateJws(jws, keys.publicKey, {now: () => 1_790_000_001})]) {
      decoded.products.forEach((line, i) => expect(line.price).toBeInstanceOf(kinds[i]));
      expect(JSON.stringify(decoded.toJwtClaims())).toBe(payload);
      expect(JSON.stringify(decoded.toJwtClaims())).toBe(JSON.stringify(signed.toJwtClaims()));
      expect(computeCartHash({...base, products: decoded.products, maximumTotalCents: decoded.maximum_total_cents})).toBe(signed.cart_hash);
      expect(decoded.dueNowCents).toBe(1600);
    }
    expect(payload).not.toMatch(/quotedCents|dueNowCents/);
  });

  it('answers dueNowCents from the lines and keeps it out of the claims', () => {
    const cart = new CartMandate(init([lines[0]!, lines[3]!]));
    expect(cart.dueNowCents).toBe(1300);
    expect(Object.keys(cart.toJwtClaims())).not.toContain('dueNowCents');
    expect(new CartMandate(init([])).dueNowCents).toBe(0);
  });

  it('refuses a malformed price in a JWS with RangeError at decode', () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const bad = {...JSON.parse(JSON.stringify(lines[0])), price: {type: 'fixed', amount_cents: -1}};
    const jws = `${b64({alg: 'ES256'})}.${b64({...init([]), products: [bad]})}.c2ln`;
    expect(() => decodeCartMandateJws(jws)).toThrow(RangeError);
  });

  it('rejects a signed CartMandate whose cart_hash does not match canonical claims and rejects mismatched maximum_total_cents', async () => {
    const keys = await generateLaneKeyPair();
    const forged = new CartMandate({
      ...init([lines[0]!]),
      maximum_total_cents: 1000,
      cart_hash: `sha256:${'f'.repeat(64)}`,
    });
    const forgedJws = await signJws(keys, forged);
    await expect(verifyCartMandateJws(forgedJws, keys.publicKey, {now: () => 1_790_000_001})).rejects.toMatchObject({
      name: 'Ap2CryptoError',
      code: 'ap2_cart_hash_mismatch',
    });
    expect(verifyCartMandateIntegrity(forged)).toMatchObject({ok: false, code: 'ap2_cart_hash_mismatch'});

    const mismatchedTotal = new CartMandate({
      ...init([lines[0]!]),
      maximum_total_cents: 500,
      cart_hash: computeCartHash({...base, products: [lines[0]!], maximumTotalCents: 500}),
    });
    expect(verifyCartMandateIntegrity(mismatchedTotal)).toMatchObject({ok: false, code: 'invalid_request'});
  });
});
