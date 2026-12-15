import {CartSchema, LineItemSchema} from '@getonlane/mcp-payments-proto';
import {describe, expect, it} from 'vitest';
import {defineLineItem, DiscountPrice, FixedPrice, price, RecurringPrice, VariablePrice, type LineItemPrice} from '../index.js';
import {MAX_BILLING_TERMS_LENGTH} from '../definitions.js';
import {BillingSessionSnapshot} from './cart.js';
import {BasePrice, lineItemPriceFromWire} from './prices.js';
import {computeCartHash} from '../mandates/cart-mandate.js';

const P = defineLineItem({id: 'p', title: 'P'});
const line = (price: LineItemPrice, quantity = 1) => BillingSessionSnapshot.line(P, {quantity, price});
const predicted = (lines: readonly ReturnType<typeof line>[]) =>
  new BillingSessionSnapshot(lines.map((lineItem) => ({lineItem}))).predictedBudgetCents;
const terms = '$0.20 per GPU minute, billed as used';

const FIXED_MESSAGE = 'fixed amount_cents must be a non-negative integer';
const VARIABLE_MESSAGE = `variable needs billing_terms of 1 to ${MAX_BILLING_TERMS_LENGTH} characters and a quote_cents of zero or more integer cents`;
const RECURRING_MESSAGE = 'recurring needs a positive integer amount_cents, a frequency other than ON_DEMAND, and a quote_cents of zero or more integer cents';

describe('a line item price is valid once constructed', () => {
  it.each([
    {amount_cents: -1},
    {amount_cents: 1.5},
    {amount_cents: 2 ** 53},
    {amount_cents: Number.NaN},
    {amount_cents: Number.POSITIVE_INFINITY},
    {amount_cents: '5'},
    {},
  ])('FixedPrice refuses %j', (fields) => {
    expect(() => new FixedPrice(fields as never)).toThrow(new RangeError(FIXED_MESSAGE));
  });

  it.each([
    {},
    {quote_cents: 100},
    {billing_terms: ''},
    {billing_terms: '   '},
    {billing_terms: 'x'.repeat(281)},
    {billing_terms: 42},
    {billing_terms: terms, quote_cents: -1},
    {billing_terms: terms, quote_cents: 1.5},
    {billing_terms: terms, quote_cents: null},
    {billing_terms: terms, quote_cents: '5'},
  ])('VariablePrice refuses %j', (fields) => {
    expect(() => new VariablePrice(fields as never)).toThrow(new RangeError(VARIABLE_MESSAGE));
  });

  it('VariablePrice derives predicted budget from rate * estimated_units and rejects estimated_units without rate', () => {
    const rated = new VariablePrice({
      billing_terms: terms,
      rate: {unit: 'gpu_minute', unit_price_cents: 20},
      estimated_units: '15.0',
    });
    expect(rated.estimated_units).toBe('15');
    expect(rated.quotedCents).toBe(300);
    expect(rated.dueNowCents).toBe(0);
    expect(() => new VariablePrice({billing_terms: terms, estimated_units: '10'})).toThrow(RangeError);
    expect(
      () =>
        new VariablePrice({
          billing_terms: terms,
          rate: {unit: 'gpu_minute', unit_price_cents: 20},
          estimated_units: '0',
        }),
    ).toThrow(RangeError);
  });

  it.each([
    {amount_cents: 100, frequency: 'ON_DEMAND'},
    {amount_cents: 100, frequency: 'monthly'},
    {amount_cents: 0, frequency: 'MONTHLY'},
    {amount_cents: 100},
    {amount_cents: 100, frequency: 'MONTHLY', quote_cents: -1},
    {amount_cents: 100, frequency: 'MONTHLY', quote_cents: 1.5},
    {amount_cents: 100, frequency: 'MONTHLY', quote_cents: 2 ** 53},
  ])('RecurringPrice refuses %j', (fields) => {
    expect(() => new RecurringPrice(fields as never)).toThrow(new RangeError(RECURRING_MESSAGE));
  });

  it('accepts the edges of each rule', () => {
    expect(new FixedPrice({amount_cents: 0}).amount_cents).toBe(0);
    expect(new VariablePrice({billing_terms: 'x'.repeat(280)}).billing_terms).toHaveLength(280);
    expect(new VariablePrice({billing_terms: terms, quote_cents: 0}).quote_cents).toBe(0);
    expect(new VariablePrice({billing_terms: terms, quote_cents: 999_999}).quote_cents).toBe(999_999);
    expect(new RecurringPrice({amount_cents: 1, frequency: 'ANNUALLY'}).frequency).toBe('ANNUALLY');
    expect(new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY', quote_cents: 0}).quote_cents).toBe(0);
    expect(new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY', quote_cents: 100}).quote_cents).toBe(100);
  });

  it('ignores a type that a JavaScript caller passes', () => {
    expect(new FixedPrice({type: 'variable', amount_cents: 5} as never).type).toBe('fixed');
  });

  it('serializes to the bytes of the plain price literal, with an absent optional field as an absent key', () => {
    const pairs: Array<[LineItemPrice, object]> = [
      [new FixedPrice({amount_cents: 500}), {type: 'fixed', amount_cents: 500}],
      [new VariablePrice({quote_cents: 200, billing_terms: terms}), {type: 'variable', billing_terms: terms, quote_cents: 200}],
      [new VariablePrice({billing_terms: terms}), {type: 'variable', billing_terms: terms}],
      [new VariablePrice({billing_terms: terms, quote_cents: undefined}), {type: 'variable', billing_terms: terms}],
      [
        new RecurringPrice({quote_cents: 2700, frequency: 'MONTHLY', amount_cents: 900}),
        {type: 'recurring', amount_cents: 900, frequency: 'MONTHLY', quote_cents: 2700},
      ],
      [new RecurringPrice({amount_cents: 900, frequency: 'WEEKLY'}), {type: 'recurring', amount_cents: 900, frequency: 'WEEKLY'}],
      [new RecurringPrice({amount_cents: 900, frequency: 'WEEKLY', quote_cents: undefined}), {type: 'recurring', amount_cents: 900, frequency: 'WEEKLY'}],
    ];
    for (const [price, literal] of pairs) {
      expect(JSON.stringify(price)).toBe(JSON.stringify(literal));
      expect(Object.keys(price)).toEqual(Object.keys(literal));
      expect('quote_cents' in price).toBe('quote_cents' in literal);
    }
  });

  it('drops a field the price does not have', () => {
    expect(JSON.stringify(new FixedPrice({amount_cents: 1, unit: 'x'} as never))).toBe('{"type":"fixed","amount_cents":1}');
  });

  it('freezes the instance', () => {
    const price = new FixedPrice({amount_cents: 500});
    expect(Object.isFrozen(price)).toBe(true);
    expect(() => {
      (price as {amount_cents: number}).amount_cents = 1;
    }).toThrow(TypeError);
  });

  it('builds each price on one base class that owns the construction, and keeps only the two getters and toProto on each subclass', () => {
    for (const Price of [FixedPrice, VariablePrice, RecurringPrice]) {
      expect(Object.getPrototypeOf(Price.prototype)).toBe(BasePrice.prototype);
      expect(Object.getOwnPropertyNames(Price.prototype).sort()).toEqual(['constructor', 'dueNowCents', 'quotedCents', 'toProto']);
    }
    expect(new VariablePrice({billing_terms: terms})).toBeInstanceOf(BasePrice);
    expect({type: 'fixed', amount_cents: 1}).not.toBeInstanceOf(BasePrice);
  });

  it('keeps the base class out of every entry point', async () => {
    expect('BasePrice' in (await import('../index.js'))).toBe(false);
  });

  it('narrows on type', () => {
    const price: LineItemPrice = new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'});
    expect(price.type === 'recurring' ? price.frequency : null).toBe('MONTHLY');
  });

  it('refuses a plain price literal in BillingSessionSnapshot.line', () => {
    expect(() => BillingSessionSnapshot.line(P, {price: {type: 'fixed', amount_cents: 1} as never})).toThrow(
      new TypeError('line item "p" price must be a FixedPrice, a VariablePrice, a RecurringPrice or a DiscountPrice'),
    );
  });
});

export function refusedAtCompileTime(): void {
  // @ts-expect-error a plain literal is not a constructed price
  const fixed: LineItemPrice = {type: 'fixed', amount_cents: 1};
  // @ts-expect-error a plain literal is not a constructed price
  line({type: 'variable', billing_terms: terms});
  // @ts-expect-error a variable price needs billing_terms
  new VariablePrice({quote_cents: 1});
  // @ts-expect-error a variable price has no maximum
  new VariablePrice({billing_terms: terms, max_cents: 1});
  // @ts-expect-error a variable price has no estimate apart from its quote or estimated_units
  new VariablePrice({billing_terms: terms, estimated_cents: 1});
  // @ts-expect-error a recurring price has no limit on its periods
  new RecurringPrice({amount_cents: 1, frequency: 'MONTHLY', max_occurrences: 3});
  // @ts-expect-error a recurring price never runs on demand
  new RecurringPrice({amount_cents: 1, frequency: 'ON_DEMAND'});
  // @ts-expect-error a fixed price takes no type
  new FixedPrice({type: 'fixed', amount_cents: 1});
  void fixed;
}

describe('lineItemPriceFromWire', () => {
  it.each([
    [{type: 'fixed', amount_cents: 500}, FixedPrice],
    [{type: 'variable', billing_terms: terms, quote_cents: 200}, VariablePrice],
    [{type: 'variable', billing_terms: terms}, VariablePrice],
    [{type: 'recurring', amount_cents: 900, frequency: 'MONTHLY', quote_cents: 2700}, RecurringPrice],
    [{type: 'recurring', amount_cents: 900, frequency: 'MONTHLY'}, RecurringPrice],
  ] as const)('builds the class of %j', (wire, kind) => {
    const price = lineItemPriceFromWire(wire);
    expect(price).toBeInstanceOf(kind);
    expect(JSON.stringify(price)).toBe(JSON.stringify(wire));
  });

  it('refuses an unknown type and an invalid price', () => {
    expect(() => lineItemPriceFromWire({type: 'metered', unit_price_cents: 5} as never)).toThrow(new RangeError('unknown price type "metered"'));
    expect(() => lineItemPriceFromWire({type: 'fixed', amount_cents: -1})).toThrow(new RangeError(FIXED_MESSAGE));
  });
});

describe('a line item carries one discriminated price', () => {
  it('keeps the price on the line and no capture mode', () => {
    const price = new VariablePrice({billing_terms: terms, quote_cents: 200});
    const l = line(price);
    expect(l.price).toBe(price);
    expect(l).not.toHaveProperty('fulfillment');
    expect(l).not.toHaveProperty('amount_cents');
  });

  it('caps billing_terms at 280 characters', () => {
    expect(MAX_BILLING_TERMS_LENGTH).toBe(280);
    expect(line(new VariablePrice({billing_terms: 'x'.repeat(280)})).price).toMatchObject({type: 'variable'});
  });
});

describe('the cart hash', () => {
  const base = {
    resource: 'https://shop.example/mcp',
    checkoutId: 'chk_1',
    sessionOwner: 'usr_1',
    toolCall: {tool_name: 'run', args_hash: 'sha256:00'},
    maximumTotalCents: 5000,
    acceptedProcessors: ['proc'],
  };

  it('covers the billing_terms of a variable line', () => {
    const hash = (billing_terms: string) =>
      computeCartHash({...base, lineItems: [line(new VariablePrice({billing_terms, quote_cents: 500}))], maximumTotalCents: 500});
    expect(hash(terms)).not.toBe(hash('$0.40 per GPU minute, billed as used'));
  });

  it('covers the quote, estimated_units, predictedBudgetCents, and description', () => {
    const hash = (price: LineItemPrice) => computeCartHash({...base, lineItems: [line(price)]});
    expect(hash(new VariablePrice({billing_terms: terms, quote_cents: 200}))).not.toBe(hash(new VariablePrice({billing_terms: terms})));
    expect(hash(new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 1200}))).not.toBe(
      hash(new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY'})),
    );
    expect(computeCartHash({...base, lineItems: [], predictedBudgetCents: 500})).not.toBe(
      computeCartHash({...base, lineItems: [], predictedBudgetCents: 1000}),
    );
    expect(computeCartHash({...base, lineItems: [], description: 'Bid #1'})).not.toBe(
      computeCartHash({...base, lineItems: [], description: 'Bid #2'}),
    );
  });

  it('signs a line with no product kind', () => {
    expect(Object.keys(line(new FixedPrice({amount_cents: 1000})))).toEqual(['id', 'version', 'title', 'quantity', 'price']);
  });

  it('produces deterministic distinct hashes for fixed, variable, recurring, and combined line items', () => {
    const fixed = line(new FixedPrice({amount_cents: 1000}), 2);
    const variable = line(new VariablePrice({billing_terms: terms, quote_cents: 200}));
    const recurring = line(new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 1200}));
    const hashes = [
      computeCartHash({...base, lineItems: [fixed]}),
      computeCartHash({...base, lineItems: [variable]}),
      computeCartHash({...base, lineItems: [recurring]}),
      computeCartHash({...base, lineItems: [fixed, variable, recurring]}),
    ];
    expect(new Set(hashes).size).toBe(4);
    for (const h of hashes) expect(h).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computeCartHash({...base, lineItems: [fixed]})).toBe(hashes[0]);
  });
});

describe('the cart predicted budget is the sum of the line quotes and rated estimates', () => {
  const fixed = line(new FixedPrice({amount_cents: 1000}), 2);

  it.each([
    ['a fixed line, its amount', new FixedPrice({amount_cents: 1000}), 1000],
    ['a free fixed line, zero', new FixedPrice({amount_cents: 0}), 0],
    ['a variable line with a quote, the quote', new VariablePrice({billing_terms: terms, quote_cents: 700}), 700],
    [
      'a variable line with rate and estimated_units, the rated estimate',
      new VariablePrice({billing_terms: terms, rate: {unit: 'gpu_minute', unit_price_cents: 20}, estimated_units: '25'}),
      500,
    ],
    ['a variable line without a quote, zero', new VariablePrice({billing_terms: terms}), 0],
    ['a recurring line with a quote, the quote', new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 3600}), 3600],
    ['a recurring line with a quote below one period, the quote', new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 100}), 100],
    ['a recurring line without a quote, one period', new RecurringPrice({amount_cents: 300, frequency: 'WEEKLY'}), 300],
  ] as const)('counts %s', (_label, price, cents) => {
    expect(predicted([line(price)])).toBe(cents);
  });

  it('sums every line and refuses no open-ended line', () => {
    const lines = [
      fixed,
      line(new VariablePrice({billing_terms: terms})),
      line(new VariablePrice({billing_terms: terms, quote_cents: 250})),
      line(new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY'})),
      line(new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 1200})),
    ];
    const items = lines.map((l, i) => ({...l, id: `p${i}`}));
    expect(predicted(items)).toBe(1000 + 0 + 250 + 300 + 1200);
    expect(predicted([])).toBe(0);
  });
});

describe('a price derives what its line counts toward the budget and what it bills at the close', () => {
  it.each([
    ['a fixed line', new FixedPrice({amount_cents: 1000}), 1000, 1000],
    ['a free fixed line', new FixedPrice({amount_cents: 0}), 0, 0],
    ['a variable line with a quote', new VariablePrice({billing_terms: terms, quote_cents: 700}), 700, 0],
    ['a variable line without a quote', new VariablePrice({billing_terms: terms}), 0, 0],
    ['a recurring line with a quote', new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 3600}), 3600, 300],
    ['a recurring line with a quote below one period', new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', quote_cents: 100}), 100, 300],
    ['a recurring line without a quote', new RecurringPrice({amount_cents: 300, frequency: 'WEEKLY'}), 300, 300],
  ] as const)('answers quotedCents and dueNowCents of %s', (_label, price, q, dueNow) => {
    expect([price.quotedCents, price.dueNowCents]).toEqual([q, dueNow]);
  });

  it('keeps the derived fields out of the JSON, the keys and the contract', () => {
    const prices: LineItemPrice[] = [
      new FixedPrice({amount_cents: 1000}),
      new VariablePrice({billing_terms: terms, quote_cents: 200}),
      new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY'}),
    ];
    for (const price of prices) {
      expect(Object.keys(price)).not.toContain('quotedCents');
      expect(Object.keys(price)).not.toContain('dueNowCents');
      expect(JSON.stringify(price)).not.toMatch(/quotedCents|dueNowCents/);
    }
    const fieldNames = [...CartSchema.fields, ...LineItemSchema.fields].map((f) => `${f.name}:${f.localName}`);
    expect(fieldNames.join(',')).not.toMatch(/quotedCents|dueNowCents|quoted_cents|due_now_cents/);
  });

  it('cannot be written', () => {
    const price = new FixedPrice({amount_cents: 500});
    expect(() => {
      (price as {quotedCents: number}).quotedCents = 1;
    }).toThrow(TypeError);
  });
});

describe('BillingSessionSnapshot quantity and total bounds', () => {
  it.each([0, -1, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
    'refuses BillingSessionSnapshot.remove with invalid quantity %s',
    (badQty) => {
      const session = new BillingSessionSnapshot([{lineItem: line(new FixedPrice({amount_cents: 500}), 2)}]);
      expect(() => session.remove(P.id, badQty)).toThrow(RangeError);
    },
  );

  it('refuses BillingSessionSnapshot.line with unsafe integer quantity', () => {
    expect(() => BillingSessionSnapshot.line(P, {quantity: 2 ** 53, price: new FixedPrice({amount_cents: 500})})).toThrow(RangeError);
  });

  it('refuses BillingSessionSnapshot totals that exceed Number.MAX_SAFE_INTEGER', () => {
    const p2 = defineLineItem({id: 'p2', title: 'P2'});
    const l1 = BillingSessionSnapshot.line(P, {price: new FixedPrice({amount_cents: Number.MAX_SAFE_INTEGER})});
    const l2 = BillingSessionSnapshot.line(p2, {price: new FixedPrice({amount_cents: 1})});
    expect(() => new BillingSessionSnapshot([{lineItem: l1}, {lineItem: l2}])).toThrow(RangeError);
  });
});

describe('price camelCase builders', () => {
  it('constructs frozen price class instances matching wire fields', () => {
    const f = price.fixed(500);
    expect(f).toBeInstanceOf(FixedPrice);
    expect(Object.isFrozen(f)).toBe(true);
    expect(f.amount_cents).toBe(500);

    const v = price.variable('$0.02 per 1k tokens', {
      quoteCents: 1000,
      rate: {unit: 'token', unitPriceCents: 2, perUnits: 1000},
      estimatedUnits: 50000,
    });
    expect(v).toBeInstanceOf(VariablePrice);
    expect(v.billing_terms).toBe('$0.02 per 1k tokens');
    expect(v.quote_cents).toBe(1000);
    expect(v.rate).toEqual({unit: 'token', unit_price_cents: 2, per_units: 1000});
    expect(v.estimated_units).toBe('50000');

    const vSnake = price.variable('per gpu min', {
      rate: {unit: 'gpu_minute', unit_price_cents: 20},
      estimatedUnits: '2.5',
    });
    expect(vSnake.quotedCents).toBe(50);

    const r = price.recurring(900, 'MONTHLY', {quoteCents: 10800});
    expect(r).toBeInstanceOf(RecurringPrice);
    expect(r.amount_cents).toBe(900);
    expect(r.frequency).toBe('MONTHLY');
    expect(r.quote_cents).toBe(10800);

    const dPos = price.discount(200);
    const dNeg = price.discount(-200);
    expect(dPos).toBeInstanceOf(DiscountPrice);
    expect(dPos.amount_cents).toBe(-200);
    expect(dNeg.amount_cents).toBe(-200);
  });

  it('rejects invalid discount and variable builder inputs with RangeError', () => {
    expect(() => price.discount(0)).toThrow(RangeError);
    expect(() => price.discount(1.5)).toThrow(RangeError);
    expect(() => price.fixed(-1)).toThrow(RangeError);
    expect(() => price.variable('per unit', {rate: {unit: 'u', unitPriceCents: 1}, estimatedUnits: Number.POSITIVE_INFINITY})).toThrow(RangeError);
  });
});
