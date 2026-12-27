import {describe, expect, it} from 'vitest';
import {stableJson} from '../lib/json.js';
import {argsHash} from './base.js';

describe('purchase primitives', () => {
  it('produces deterministic argsHash independent of object key order and undefined keys', async () => {
    expect(await argsHash({b: 2, a: 1})).toBe(await argsHash({a: 1, b: 2, c: undefined}));
    expect(await argsHash({ticker: 'NVDA'})).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses NaN, Infinity, and lone surrogates in stableJson', () => {
    expect(() => stableJson(Number.NaN)).toThrow(RangeError);
    expect(() => stableJson(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => stableJson('\uD800')).toThrow(RangeError);
  });
});
