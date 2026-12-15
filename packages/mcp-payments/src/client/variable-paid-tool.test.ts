import {describe, expect, it} from 'vitest';
import {price} from '../index.js';
import {SharedCart, mcpCallId, sharedToolOf} from './variable-paid-tool.js';

const HASH = `sha256:${'a'.repeat(64)}`;
const search = sharedToolOf({name: 'search', price: price.metered('$0.02 per query', {unit: 'query', unitPriceCents: 2}), unitsPerCall: 3}, HASH);
const summarize = sharedToolOf({name: 'summarize', price: price.variable('up to $0.50', {maxCentsPerCharge: 50})}, HASH);
const crawl = sharedToolOf({name: 'crawl', price: price.metered('$0.05 per page', {unit: 'page', unitPriceCents: 5}), maxUnitsPerCall: '2.5'}, HASH);
const render = sharedToolOf(
  {
    name: 'render',
    price: price.metered('$0.02 per second', {unit: 'second', unitPriceCents: 2}),
    maxUnitsPerCall: 10,
    callFee: price.metered('$0.10 per call', {unit: 'call', unitPriceCents: 10}),
  },
  HASH,
);

describe('the shared cart of the variable paid tools', () => {
  it('keys the cart by `paid@<variableBudget.name>`, default `paid@shared`, which no fixed paid tool id `<name>:<64 hex>` can equal', () => {
    expect(new SharedCart().quoteId).toBe('paid@shared');
    expect(new SharedCart({name: 'search-pack'}).quoteId).toBe('paid@search-pack');
    expect(new SharedCart().quoteId).not.toMatch(/:[0-9a-f]{64}$/);
    expect(() => new SharedCart({name: 'bad name'})).toThrow(TypeError);
    expect(() => new SharedCart({name: ''})).toThrow(TypeError);
  });

  it('lists one line per tool line, in the order of the line ids, each bound to its tool and contract hash', () => {
    const cart = new SharedCart();
    cart.add(summarize);
    cart.add(search);
    expect(cart.terms().lineTools).toEqual([
      {lineItemId: 'tool:search', tool: 'search', contractHash: HASH},
      {lineItemId: 'tool:summarize', tool: 'summarize', contractHash: HASH},
    ]);
    expect(cart.terms().lineItems.map((l) => l.id)).toEqual(['tool:search', 'tool:summarize']);
  });

  it('gives a tool with a call fee a metered `call` line beside its usage line, and counts the fee in its least and most call', () => {
    expect([...render.lines.keys()]).toEqual(['tool:render', 'tool:render:call']);
    const cart = new SharedCart({maximumTotalCents: 30});
    cart.add(render);
    expect(cart.floorCents()).toBe(10);
    expect(cart.terms().lineTools.map((t) => [t.lineItemId, t.tool])).toEqual([
      ['tool:render', 'render'],
      ['tool:render:call', 'render'],
    ]);
    expect(() => new SharedCart({maximumTotalCents: 29}).add(render)).toThrow(/more than variableBudget/);
  });

  it('closes below the least charge of any tool, and at 1 cent when a tool can bill nothing', () => {
    const rated = new SharedCart();
    rated.add(search);
    expect(rated.floorCents()).toBe(6);
    const mixed = new SharedCart();
    mixed.add(search);
    mixed.add(crawl);
    expect(mixed.floorCents()).toBe(1);
  });

  it('takes units per call only on a metered price, no per-call field on a variable price, and a call fee only in the unit `call`', () => {
    const cart = new SharedCart({maximumTotalCents: 40});
    cart.add(search);
    expect(() => cart.add(search)).toThrow(TypeError);
    expect(() => cart.add({...search, name: 'search_again'})).toThrow(/repeats the line item/);
    expect(() => cart.add(summarize)).toThrow(/more than variableBudget/);
    expect(() => sharedToolOf({name: 'x', price: price.metered('per page', {unit: 'page', unitPriceCents: 5})} as never, HASH)).toThrow(TypeError);
    expect(() => sharedToolOf({name: 'x', price: price.variable('per use', {maxCentsPerCharge: 5}), unitsPerCall: 1} as never, HASH)).toThrow(/metered/);
    expect(() => sharedToolOf({name: 'x', price: price.variable('per use', {maxCentsPerCharge: 5}), maxCentsPerCall: 5} as never, HASH)).toThrow(TypeError);
    expect(() =>
      sharedToolOf(
        {name: 'x', price: price.variable('per use', {maxCentsPerCharge: 5}), callFee: price.metered('per page', {unit: 'page', unitPriceCents: 5})},
        HASH,
      ),
    ).toThrow(/unit "call"/);
    expect(() => new SharedCart({maximumTotalCents: 0})).toThrow(TypeError);
  });
});

describe('mcpCallId', () => {
  it('answers the session id and the request id of an MCP handler context, and undefined without a session id or a request id', () => {
    expect(mcpCallId({sessionId: 's1', requestId: 7})).toBe('s1:7');
    expect(mcpCallId({requestId: 'r'})).toBeUndefined();
    expect(mcpCallId({sessionId: '', requestId: 'r'})).toBeUndefined();
    expect(mcpCallId({sessionId: 's1'})).toBeUndefined();
    expect(mcpCallId(null)).toBeUndefined();
  });
});
