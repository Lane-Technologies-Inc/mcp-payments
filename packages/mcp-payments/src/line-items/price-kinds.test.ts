import {describe, expect, it} from 'vitest';
import {create} from '@bufbuild/protobuf';
import {LineItemPriceSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {validateLineCharge} from './quote.js';
import {BasePrice, VariablePrice, lineItemPriceFromWire, price, type LineItem} from './prices.js';

const line = (id: string, p: LineItem['price']): LineItem => ({id, version: 1, title: id, quantity: 1, price: p});

describe('the three price kinds', () => {
  it('builds a metered price from a signed rate and a variable price from a cap per charge', () => {
    const metered = price.metered('$0.02 per 1,000 tokens', {unit: 'token', unitPriceCents: 2, perUnits: 1000, estimatedUnits: 5000});
    expect(metered).toBeInstanceOf(VariablePrice);
    expect(metered.rate).toEqual({unit: 'token', unit_price_cents: 2, per_units: 1000, estimated_units: '5000'});
    expect(metered.open).toBeUndefined();
    expect(metered.expectedCents).toBe(10);

    const variable = price.variable('Up to $0.50 per summary', {maxCentsPerCharge: 50});
    expect(variable.open).toEqual({max_cents_per_charge: 50});
    expect(variable.rate).toBeUndefined();
    expect(variable.expectedCents).toBe(0);
    expect(price.variable('Up to $0.50', {maxCentsPerCharge: 50, expectedCents: 20}).expectedCents).toBe(20);
  });

  it('round-trips both kinds over the proto oneof and the JSON of a signed cart', () => {
    for (const p of [
      price.metered('$0.20 per GPU minute', {unit: 'gpu_minute', unitPriceCents: 20, estimatedUnits: '12.50'}),
      price.variable('Up to $1.00', {maxCentsPerCharge: 100, expectedCents: 40}),
    ]) {
      const decoded = BasePrice.fromProto(create(LineItemPriceSchema, p.toProto()));
      expect(decoded).toEqual(p);
      expect(lineItemPriceFromWire(JSON.parse(JSON.stringify(p)))).toEqual(p);
    }
    const wire = create(LineItemPriceSchema, price.variable('Up to $1.00', {maxCentsPerCharge: 100}).toProto());
    expect(wire.type.case === 'variable' && wire.type.value.kind.case).toBe('open');
  });

  it('refuses a variable price with neither or both kinds, and a cap that is not positive integer cents', () => {
    expect(() => new VariablePrice({billing_terms: 'per use'} as never)).toThrow(RangeError);
    expect(
      () => new VariablePrice({billing_terms: 'per use', rate: {unit: 'call', unit_price_cents: 5}, open: {max_cents_per_charge: 5}} as never),
    ).toThrow(RangeError);
    expect(() => price.variable('per use', {maxCentsPerCharge: 0})).toThrow(RangeError);
    expect(() => price.variable('per use', {maxCentsPerCharge: 1.5})).toThrow(RangeError);
    expect(() => price.metered(' ', {unit: 'call', unitPriceCents: 5})).toThrow(RangeError);
    expect(() => BasePrice.fromProto(create(LineItemPriceSchema, {type: {case: 'variable', value: {billingTerms: 'per use'}}}))).toThrow(RangeError);
  });
});

describe('charge admission by price kind', () => {
  const tokens = line('tokens', price.metered('$0.02 per 1,000 tokens', {unit: 'token', unitPriceCents: 2, perUnits: 1000}));
  const summary = line('summary', price.variable('Up to $0.50', {maxCentsPerCharge: 50}));

  it('computes the amount of a metered charge from the signed rate, and refuses cents that are not the rate result', () => {
    expect(validateLineCharge({lineItems: [tokens], lineItemId: 'tokens', usage: {quantity: '2500', unit: 'token'}})).toEqual({ok: true, amountCents: 5});
    expect(validateLineCharge({lineItems: [tokens], lineItemId: 'tokens', usage: {quantity: '2500', unit: 'token'}, amountCents: 5})).toEqual({ok: true, amountCents: 5});
    expect(validateLineCharge({lineItems: [tokens], lineItemId: 'tokens', usage: {quantity: '2250', unit: 'token'}})).toEqual({ok: true, amountCents: 5});
    expect(validateLineCharge({lineItems: [tokens], lineItemId: 'tokens', usage: {quantity: '2250', unit: 'token'}, amountCents: 4})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems: [tokens], lineItemId: 'tokens', usage: {quantity: '2500', unit: 'token'}, amountCents: 6})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems: [tokens], lineItemId: 'tokens', amountCents: 5})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems: [tokens], lineItemId: 'tokens', usage: {quantity: '2500', unit: 'page'}})).toMatchObject({ok: false});
  });

  it('caps a variable charge at max_cents_per_charge and refuses usage on it', () => {
    expect(validateLineCharge({lineItems: [summary], lineItemId: 'summary', amountCents: 50})).toEqual({ok: true, amountCents: 50});
    expect(validateLineCharge({lineItems: [summary], lineItemId: 'summary', amountCents: 51})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems: [summary], lineItemId: 'summary', usage: {quantity: '1', unit: 'call'}, amountCents: 5})).toMatchObject({ok: false});
  });
});
