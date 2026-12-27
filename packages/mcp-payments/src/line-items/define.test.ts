import {describe, expect, it} from 'vitest';
import {defineLineItem} from '../index.js';
import {lineItemHash} from './line-items.js';
import type {LineItemDefinitionInput} from './line-items.js';

const fullShape = {
  version: 1,
  fulfillment: {},
} as const;

describe('defineLineItem validates every input that has the full LineItemDefinition shape', () => {
  it('trims the id and refuses an unknown claim, bad metadata, and a missing title', () => {
    expect(defineLineItem({...fullShape, id: ' sku-1 ', title: 'Sku'}).id).toBe('sku-1');
    expect(() =>
      defineLineItem({
        ...fullShape,
        id: 'sku-1',
        title: 'Sku',
        fulfillment: {...fullShape.fulfillment, requiredBuyerFields: ['emial']},
      } as unknown as LineItemDefinitionInput),
    ).toThrow(/unknown requiredBuyerField/);
    expect(() =>
      defineLineItem({...fullShape, id: 'sku-1', title: 'Sku', metadata: {cost: 12}} as unknown as LineItemDefinitionInput),
    ).toThrow(TypeError);
    expect(() => defineLineItem({...fullShape, id: 'sku-2'} as LineItemDefinitionInput)).toThrow(/non-empty title/);
  });

  it('answers the same line item when it normalizes its own output', () => {
    const once = defineLineItem({
      id: 'sku-3',
      title: 'Sku',
      extensions: {'acme/v1': {a: 1}},
      fulfillment: {requiredBuyerFields: ['date_of_birth', 'date_of_birth']},
      metadata: {cost: '12'},
    });
    expect(defineLineItem(once)).toEqual(once);
  });

  it('defines a line item with no kind, and hashes its id, title, version and fulfillment', async () => {
    const lineItem = defineLineItem({id: 'sku-9', title: 'Sku'});
    expect(lineItem).toEqual({id: 'sku-9', version: 1, title: 'Sku', fulfillment: {}});
    expect(await lineItemHash(lineItem)).toBe('sha256:ef39f5dbe12b329238ce9091ebe7ba58eead405ccb04641124769b08d203c38c');
  });
});
