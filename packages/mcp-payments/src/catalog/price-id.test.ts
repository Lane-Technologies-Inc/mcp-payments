import {describe, expect, it} from 'vitest';
import {FixedPrice} from './prices.js';
import {catalogSyncResultFromProto, lineFields, lineOf} from './products.js';

describe('a line that names a stored price', () => {
  it('sends price_id and no price', () => {
    expect(lineFields({lineItemId: 'prod_1', priceId: 'price_1', quantity: 2})).toEqual({
      itemRef: {case: 'productId', value: 'prod_1'},
      quantity: 2,
      priceId: 'price_1',
    });
  });

  it('sends an inline price unchanged', () => {
    expect(lineFields({lineItemId: 'prod_1', price: new FixedPrice({amount_cents: 500})})).toEqual({
      itemRef: {case: 'productId', value: 'prod_1'},
      price: {type: {case: 'fixed', value: {amountCents: 500n}}},
    });
  });

  it('refuses both, neither, and a price id on an inline item', () => {
    const one = /exactly one of price and priceId/;
    expect(() => lineFields({lineItemId: 'prod_1'})).toThrow(one);
    expect(() => lineFields({lineItemId: 'prod_1', priceId: 'price_1', price: new FixedPrice({amount_cents: 1})})).toThrow(one);
    expect(() => lineFields({id: 'adhoc', title: 'Ad hoc', priceId: 'price_1'})).toThrow(/lineItemId of a catalog line item/);
    expect(() => lineFields({lineItemId: 'prod_1', priceId: ' '})).toThrow(/non-empty/);
  });

  it('reads price_id from the wire', () => {
    expect(lineOf({itemRef: {case: 'productId', value: 'prod_1'}, priceId: 'price_1'}, 'line')).toEqual({lineItemId: 'prod_1', priceId: 'price_1'});
    expect(() => lineOf({itemRef: {case: 'productId', value: 'prod_1'}}, 'line')).toThrow(/exactly one of price and price_id/);
  });
});

describe('a catalog sync result', () => {
  it('names the ids that the console owns', () => {
    const result = catalogSyncResultFromProto({$typeName: 'mcp_payments.processor.v1.CatalogSyncResult', mode: 1, created: 1, updated: 0, archived: 0, refusedProductIds: ['prod_1']});
    expect(result).toEqual({mode: 'upsert', created: 1, updated: 0, archived: 0, refusedLineItemIds: ['prod_1']});
  });
});
