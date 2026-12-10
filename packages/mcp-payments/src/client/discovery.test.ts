import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {stableJson} from '../lib/json.js';
import {listedToolContractHash} from './discovery.js';

const fixture: typeof import('../../fixtures/tool-contracts.fixture.json', {with: {type: 'json'}}) = JSON.parse(readFileSync(new URL('../../fixtures/tool-contracts.fixture.json', import.meta.url), 'utf8'));
const RESOURCE = new URL('https://tools.example/mcp');
type Listed = {name: string} & Record<string, unknown>;
const base: Listed = {
  name: 'search_products',
  description: 'Search the merchant catalog.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {enum: [10, 20, 50], type: 'integer'},
      q: {type: 'string'},
    },
    required: ['q'],
  },
};
const priced = (price: unknown, tags: readonly string[] = ['catalog', 'search'], tool: Partial<Listed> = {}): string =>
  listedToolContractHash(RESOURCE, {...base, ...tool, _meta: {'lane/price': price, 'lane/tags': tags}});

describe('the form of a contract hash', () => {
  it('answers sha256: and 64 lowercase hex for a priced and for an unpriced tool, the form that RequirePayment checks', () => {
    for (const hash of [priced({cents: 250}), listedToolContractHash(RESOURCE, base)]) {
      expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });
});

describe('the contract hash of a priced tool', () => {
  it('drops the `$schema` dialect marker, so a zod conversion hashes like the SDK publication', () => {
    const withDialect = {inputSchema: {$schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: {}}};
    const without = {inputSchema: {type: 'object', properties: {}}};
    expect(priced({cents: 100}, [], withDialect)).toBe(priced({cents: 100}, [], without));
  });

  it('sorts Lane tags and drops a repeat', () => {
    expect(priced({cents: 250}, ['search', 'catalog', 'search'])).toBe(priced({cents: 250}, ['catalog', 'search']));
  });

  it('is deterministic and drifts on a price or description change', () => {
    const h1 = priced({cents: 250, currency: 'USD'});
    expect(priced({cents: 250, currency: 'USD'})).toBe(h1);
    expect(priced({cents: 300, currency: 'USD'})).not.toBe(h1);
    expect(priced({cents: 250, currency: 'USD'}, undefined, {description: 'Changed'})).not.toBe(h1);
  });

  it('hashes the wire form, so an undefined field is the same as an absent one', () => {
    expect(priced({cents: 500}, [], {description: undefined, outputSchema: undefined})).toBe(
      listedToolContractHash(RESOURCE, {name: base.name, inputSchema: base.inputSchema, _meta: {'lane/price': {cents: 500}, 'lane/tags': []}}),
    );
  });

  it('refuses a nameless tool', () => {
    expect(() => listedToolContractHash(RESOURCE, {name: '', _meta: {'lane/price': {cents: 1}}})).toThrow(TypeError);
  });
});

describe('every price form has a contract', () => {
  it('prices every tool in USD and hashes a cents price with its currency', () => {
    expect(priced({cents: 1500})).toBe(priced({cents: 1500, currency: 'USD'}));
    expect(() => priced({cents: 0, currency: 'USD'})).not.toThrow();
    expect(priced({dynamic: true})).toBe(priced({dynamic: true, currency: 'USD'}));
  });

  it('refuses a price that names a currency other than USD', () => {
    for (const p of [{cents: 5, currency: 'EUR'}, {cents: 5, currency: 'usd'}, {dynamic: true, currency: 'EUR'}, {dynamic: true, currency: ''}]) {
      expect(() => priced(p)).toThrow(new RangeError('lane/price currency must be USD'));
    }
  });

  it('accepts a dynamic price, and hashes only the bounds it names', () => {
    const unbounded = priced({dynamic: true});
    expect(priced({dynamic: true, minCents: 700, other: 1})).toBe(priced({dynamic: true, minCents: 700}));
    expect(priced({dynamic: true, minCents: 500})).not.toBe(unbounded);
    expect(priced({dynamic: true, minCents: 500})).not.toBe(priced({dynamic: true, maxCents: 500}));
    expect(priced({dynamic: true, minCents: 500, maxCents: 2500})).not.toBe(priced({dynamic: true, minCents: 500}));
  });

  it('refuses a bound that is not a whole number of cents, or a floor above the ceiling', () => {
    for (const p of [{minCents: -1}, {maxCents: 1.5}, {minCents: '5'}, {minCents: 501, maxCents: 500}]) {
      expect(() => priced({dynamic: true, ...p})).toThrow(RangeError);
    }
  });

  it('refuses a price with no valid form', () => {
    for (const p of [{}, null, [], {cents: -1}, {cents: 1.5}, {cents: 5, currency: ''}, {dynamic: 'yes'}, {micros: 500, currency: 'USD'}]) {
      expect(() => priced(p)).toThrow(RangeError);
    }
  });
});

describe('stableJson is RFC 8785 JCS', () => {
  for (const v of fixture.jcs) {
    it(v.label, () => {
      expect(stableJson(v.value)).toBe(v.canonical);
    });
  }

  for (const v of fixture.jcsRefused) {
    it(`refuses ${v.label}`, () => {
      expect(() => stableJson(v.value)).toThrow(RangeError);
    });
  }
});

describe('a served entry both runtimes refuse', () => {
  for (const v of fixture.listedRefused) {
    it(v.label, () => {
      expect(() => listedToolContractHash(new URL(v.resource), v.tool as Listed)).toThrow(RangeError);
    });
  }
});
