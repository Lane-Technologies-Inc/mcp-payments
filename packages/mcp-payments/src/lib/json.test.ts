import {describe, expect, it} from 'vitest';
import {mergeJsonExtensions, normalizeJsonExtensions, type JsonExtensions} from './json.js';

describe('normalizeJsonExtensions prototype-pollution hardening', () => {
  it('accepts ordinary nested JSON extensions', () => {
    expect(normalizeJsonExtensions({tier: 'pro', meta: {seats: 3, tags: ['a', {ok: true}]}}, 'extensions')).toEqual({
      tier: 'pro',
      meta: {seats: 3, tags: ['a', {ok: true}]},
    });
  });

  it('rejects __proto__, constructor, and prototype at top level, nested objects, and array elements', () => {
    const cases: unknown[] = [
      JSON.parse('{"__proto__":{"polluted":true}}'),
      JSON.parse('{" __proto__ ":{"polluted":true}}'),
      {constructor: {prototype: {polluted: true}}},
      {prototype: {polluted: true}},
      {nested: JSON.parse('{"__proto__":{"polluted":true}}')},
      {nested: {constructor: 'bad'}},
      {nested: {prototype: 'bad'}},
      {items: [1, JSON.parse('{"__proto__":{"polluted":true}}')]},
      {items: [{deep: [{constructor: 1}]}]},
    ];
    for (const payload of cases) {
      expect(() => normalizeJsonExtensions(payload as JsonExtensions, 'extensions')).toThrow(RangeError);
      expect(() => mergeJsonExtensions({safe: 1}, payload as JsonExtensions, 'extensions')).toThrow(RangeError);
    }
    expect(({} as {polluted?: unknown}).polluted).toBeUndefined();
  });
});
