import {describe, expect, it} from 'vitest';
import {defineProduct} from '../index.js';
import {productHash} from './products.js';
import type {ProductInput} from './products.js';

const fullShape = {
  version: 1,
  fulfillment: {},
} as const;

describe('defineProduct validates every input that has the full Product shape', () => {
  it('trims the id and refuses an unknown claim, bad metadata, and a missing title', () => {
    expect(defineProduct({...fullShape, id: ' sku-1 ', title: 'Sku'}).id).toBe('sku-1');
    expect(() =>
      defineProduct({
        ...fullShape,
        id: 'sku-1',
        title: 'Sku',
        fulfillment: {...fullShape.fulfillment, requiredBuyerFields: ['emial']},
      } as unknown as ProductInput),
    ).toThrow(/unknown requiredBuyerField/);
    expect(() =>
      defineProduct({...fullShape, id: 'sku-1', title: 'Sku', metadata: {cost: 12}} as unknown as ProductInput),
    ).toThrow(TypeError);
    expect(() => defineProduct({...fullShape, id: 'sku-2'} as ProductInput)).toThrow(/non-empty title/);
  });

  it('answers the same product when it normalizes its own output', () => {
    const once = defineProduct({
      id: 'sku-3',
      title: 'Sku',
      extensions: {'acme/v1': {a: 1}},
      fulfillment: {requiredBuyerFields: ['date_of_birth', 'date_of_birth']},
      metadata: {cost: '12'},
    });
    expect(defineProduct(once)).toEqual(once);
  });

  it('defines a product with no kind, and hashes its id, title, version and fulfillment', () => {
    const product = defineProduct({id: 'sku-9', title: 'Sku'});
    expect(product).toEqual({id: 'sku-9', version: 1, title: 'Sku', fulfillment: {}});
    expect(productHash(product)).toBe('sha256:ef39f5dbe12b329238ce9091ebe7ba58eead405ccb04641124769b08d203c38c');
  });
});
