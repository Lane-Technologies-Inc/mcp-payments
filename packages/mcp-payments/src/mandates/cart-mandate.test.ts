import {describe, expect, it} from 'vitest';
import {defineLineItem, type LineItem, type LineItemPrice} from '../index.js';
import {FixedPrice, RecurringPrice, VariablePrice} from '../line-items/prices.js';
import {generateLaneKeyPair} from '../signing.js';
import {QuoteSnapshot} from '../line-items/quote.js';
import {CartMandate, computeCartHash, decodeCartMandateJws, verifyCartMandateIntegrity, verifyCartMandateJws} from './cart-mandate.js';
import {signJws} from './mandate.js';

const base = {
  resource: 'https://shop.example/mcp',
  checkoutId: 'chk_1',
  sessionOwner: 'usr_1',
  toolCall: {tool_name: 'buy', args_hash: 'sha256:args'},
  lineItems: [] as readonly LineItem[],
  maximumTotalCents: 500,
  acceptedProcessors: ['https://pay.lane.test'],
};

describe('CartMandate.requested_buyer_fields', () => {
  it('commits the requested buyer fields into cart_hash, ignoring order and repeats', async () => {
    const none = await computeCartHash(base);
    const fields = await computeCartHash({...base, requestedBuyerFields: ['shipping_address', 'email']});
    expect(fields).not.toBe(none);
    expect(await computeCartHash({...base, requestedBuyerFields: ['email', 'shipping_address', 'email']})).toBe(fields);
    expect(await computeCartHash({...base, requestedBuyerFields: []})).toBe(none);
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
      line_items: [],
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

describe('a cart mandate holds price class instances on every path and supports budget-only envelopes', () => {
  const terms = 'Billed per task';
  const fixed = new FixedPrice({amount_cents: 1000});
  const prices: LineItemPrice[] = [
    fixed,
    new VariablePrice({billing_terms: terms, expected_cents: 200, open: {max_cents_per_charge: 1_000_000}}),
    new VariablePrice({billing_terms: terms, open: {max_cents_per_charge: 1_000_000}}),
    new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', expected_cents: 1200}),
    new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY'}),
  ];
  const item = defineLineItem({id: 'p', title: 'P'});
  const lines = prices.map((price) => QuoteSnapshot.line(item, {price}));
  const init = async (lineItems: readonly LineItem[]) => ({
    iss: 'https://shop.example/mcp',
    sub: 'usr_1',
    jti: 'cm_1',
    iat: 1_790_000_000,
    exp: 1_790_000_600,
    checkout_id: 'chk_1',
    cart_hash: await computeCartHash({...base, lineItems, maximumTotalCents: 1000 + 200 + 1200 + 300}),
    tool_call: base.toolCall,
    line_items: lineItems,
    maximum_total_cents: 1000 + 200 + 1200 + 300,
    currency: 'USD' as const,
    accepted_processors: base.acceptedProcessors,
  });
  const kinds = [FixedPrice, VariablePrice, VariablePrice, RecurringPrice, RecurringPrice];

  it('rebuilds a plain price that the constructor gets', async () => {
    const plain = JSON.parse(JSON.stringify(lines)) as LineItem[];
    const cart = new CartMandate(await init(plain));
    cart.line_items.forEach((line, i) => expect(line.price).toBeInstanceOf(kinds[i]));
    expect(cart.dueNowCents).toBe(1000 + 0 + 0 + 300 + 300);
  });

  it('signs, decodes and verifies to byte-identical claims and the same cart_hash for each price type', async () => {
    const keys = await generateLaneKeyPair();
    const signed = new CartMandate(await init(lines));
    const jws = await signJws(keys, CartMandate.from(signed));
    const payload = Buffer.from(jws.split('.')[1]!, 'base64url').toString('utf8');
    for (const decoded of [decodeCartMandateJws(jws), await verifyCartMandateJws(jws, keys.publicKey, {now: () => 1_790_000_001})]) {
      decoded.line_items.forEach((line, i) => expect(line.price).toBeInstanceOf(kinds[i]));
      expect(JSON.stringify(decoded.toJwtClaims())).toBe(payload);
      expect(JSON.stringify(decoded.toJwtClaims())).toBe(JSON.stringify(signed.toJwtClaims()));
      expect(await computeCartHash({...base, lineItems: decoded.line_items, maximumTotalCents: decoded.maximum_total_cents})).toBe(signed.cart_hash);
      expect(decoded.dueNowCents).toBe(1600);
    }
    expect(payload).not.toMatch(/expectedCents|dueNowCents/);
  });

  it('answers dueNowCents from the lines and keeps it out of the claims', async () => {
    const cart = new CartMandate(await init([lines[0]!, lines[3]!]));
    expect(cart.dueNowCents).toBe(1300);
    expect(Object.keys(cart.toJwtClaims())).not.toContain('dueNowCents');
    expect(new CartMandate(await init([])).dueNowCents).toBe(0);
  });

  it('refuses a malformed price in a JWS with RangeError at decode', async () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const bad = {...JSON.parse(JSON.stringify(lines[0])), price: {type: 'fixed', amount_cents: -1}};
    const jws = `${b64({alg: 'ES256'})}.${b64({...(await init([])), line_items: [bad]})}.c2ln`;
    expect(() => decodeCartMandateJws(jws)).toThrow(RangeError);
  });

  it('validates budget-only CartMandates without line items and enforces expected and maximum budget bounds', async () => {
    const keys = await generateLaneKeyPair();
    const budgetHash = await computeCartHash({
      ...base,
      lineItems: [],
      maximumTotalCents: 10_000,
      expectedTotalCents: 2_500,
      description: 'Auction bid envelope',
    });
    const budgetCart = new CartMandate({
      ...(await init([])),
      cart_hash: budgetHash,
      maximum_total_cents: 10_000,
      expected_total_cents: 2_500,
      description: 'Auction bid envelope',
    });
    expect(await verifyCartMandateIntegrity(budgetCart)).toEqual({ok: true, cartHash: budgetHash});
    const jws = await signJws(keys, budgetCart);
    const verified = await verifyCartMandateJws(jws, keys.publicKey, {now: () => 1_790_000_001});
    expect(verified.line_items).toEqual([]);
    expect(verified.maximum_total_cents).toBe(10_000);
    expect(verified.expected_total_cents).toBe(2_500);
    expect(verified.description).toBe('Auction bid envelope');

    const zeroBudget = new CartMandate({
      ...(await init([])),
      maximum_total_cents: 0,
      expected_total_cents: 0,
      cart_hash: await computeCartHash({...base, lineItems: [], maximumTotalCents: 0, expectedTotalCents: 0}),
    });
    expect(await verifyCartMandateIntegrity(zeroBudget)).toMatchObject({ok: false, code: 'invalid_request'});

    const overExpected = new CartMandate({
      ...(await init([])),
      maximum_total_cents: 1000,
      expected_total_cents: 1500,
      cart_hash: await computeCartHash({...base, lineItems: [], maximumTotalCents: 1000, expectedTotalCents: 1500}),
    });
    expect(await verifyCartMandateIntegrity(overExpected)).toMatchObject({ok: false, code: 'invalid_request'});
  });

  it('rejects a signed CartMandate whose cart_hash does not match canonical claims and rejects expected_total_cents below line items', async () => {
    const keys = await generateLaneKeyPair();
    const forged = new CartMandate({
      ...(await init([lines[0]!])),
      maximum_total_cents: 1000,
      cart_hash: `sha256:${'f'.repeat(64)}`,
    });
    const forgedJws = await signJws(keys, forged);
    await expect(verifyCartMandateJws(forgedJws, keys.publicKey, {now: () => 1_790_000_001})).rejects.toMatchObject({
      name: 'Ap2CryptoError',
      code: 'quote_changed',
    });
    expect(await verifyCartMandateIntegrity(forged)).toMatchObject({ok: false, code: 'quote_changed'});

    const mismatchedTotal = new CartMandate({
      ...(await init([lines[0]!])),
      maximum_total_cents: 500,
      cart_hash: await computeCartHash({...base, lineItems: [lines[0]!], maximumTotalCents: 500}),
    });
    expect(await verifyCartMandateIntegrity(mismatchedTotal)).toMatchObject({ok: false, code: 'invalid_request'});
  });
});
