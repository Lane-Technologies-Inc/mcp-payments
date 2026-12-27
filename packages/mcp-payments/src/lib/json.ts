/**
 * @file Canonical JSON text, the JSON value types, and the validation of `extensions` maps.
 */

import {MAX_EXTENSIONS_BYTES, MAX_EXTENSIONS_DEPTH} from '../definitions.js';
import {utf8ByteLength} from './web-crypto.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function jsonString(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new RangeError('a string has a lone surrogate');
  return JSON.stringify(value);
}

/** Answers RFC 8785 canonical JSON text. It drops an `undefined` member, which `canonicalJson` refuses. */
export function stableJson(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError('JSON has no NaN or Infinity');
  if (typeof value === 'string') return jsonString(value);
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${jsonString(k)}:${stableJson(record[k])}`).join(',')}}`;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

const at = (path: string, key: string) => (IDENTIFIER.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`);

const isPlainObject = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
};

/**
 * Answers the RFC 8785 canonical JSON text of a plain JSON value. Throws `TypeError` that names the path of a value
 * that is not plain JSON, such as a `Date`, a class instance, `undefined`, a hole in an array, a `bigint`, a symbol
 * key, a number that is not finite, or a string or key with a lone surrogate. The message never holds the value.
 */
export function canonicalJson(value: unknown, path = '$'): string {
  const refuse = (what: string) => new TypeError(`${path} is ${what}, not plain JSON`);
  switch (typeof value) {
    case 'string':
      if (LONE_SURROGATE.test(value)) throw refuse('a string with a lone surrogate');
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw refuse('a number that is not finite');
      return JSON.stringify(value);
    case 'boolean':
      return JSON.stringify(value);
    case 'object': {
      if (value === null) return 'null';
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) throw refuse('an array subclass');
        return `[${Array.from({length: value.length}, (_, i) => {
          if (!(i in value)) throw new TypeError(`${path}[${i}] is a hole in an array, not plain JSON`);
          return canonicalJson(value[i], `${path}[${i}]`);
        }).join(',')}]`;
      }
      if (!isPlainObject(value)) throw refuse(`a ${value.constructor?.name ?? 'non-plain'} object`);
      const record = value as Record<string, unknown>;
      if (Object.getOwnPropertySymbols(record).length > 0) throw refuse('an object with a symbol key');
      const keys = Object.keys(record).sort();
      return `{${keys
        .map((k) => {
          if (LONE_SURROGATE.test(k)) throw refuse('an object with a key that has a lone surrogate');
          return `${JSON.stringify(k)}:${canonicalJson(record[k], at(path, k))}`;
        })
        .join(',')}}`;
    }
    default:
      throw refuse(value === undefined ? 'undefined' : `a ${typeof value}`);
  }
}

/** A JSON scalar, where a number is finite. */
export type JsonPrimitive = string | number | boolean | null;
/** Any JSON value. */
export type JsonValue = JsonPrimitive | readonly JsonValue[] | {readonly [key: string]: JsonValue};

/**
 * JSON data that the buyer and the processor see, by namespace, for example
 * `{"com.acme.travel/v1": {origin: "SFO", destination: "JFK", seat: "12A"}}`. Lane strips the merchant-private
 * `metadata` before signing, but `extensions` travel in the signed `CartMandate`, its products and Lane's store, so
 * Lane Pay can read them.
 */
export type JsonExtensions = Readonly<Record<string, JsonValue>>;

const FORBIDDEN_EXTENSION_PCI_KEYS = new Set([
  'pan',
  'card_number',
  'cardnumber',
  'cvc',
  'cvv',
  'security_code',
  'securitycode',
]);

const FORBIDDEN_PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeJsonValue(value: unknown, path: string, depth: number, seen: Set<object>): JsonValue {
  if (depth > MAX_EXTENSIONS_DEPTH) {
    throw new RangeError(`${path} exceeds maximum nesting depth (${MAX_EXTENSIONS_DEPTH})`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path} must be a finite JSON number`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError(`${path} contains a circular reference`);
    seen.add(value);
    const out = value.map((item, idx) => normalizeJsonValue(item, `${path}[${idx}]`, depth + 1, seen));
    seen.delete(value);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) throw new TypeError(`${path} contains a circular reference`);
    seen.add(value);
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (FORBIDDEN_PROTOTYPE_KEYS.has(k)) {
        throw new RangeError(`${path}.${k} is forbidden (reserved prototype key)`);
      }
      if (FORBIDDEN_EXTENSION_PCI_KEYS.has(k.toLowerCase())) {
        throw new RangeError(`${path}.${k} is forbidden (raw card credentials must never enter JSON extensions)`);
      }
      out[k] = normalizeJsonValue(v, `${path}.${k}`, depth + 1, seen);
    }
    seen.delete(value);
    return out;
  }
  throw new TypeError(`${path} must be JSON-serializable (got ${typeof value})`);
}

/**
 * Validates and clones an extensions map. Throws for a value that is not JSON, a map over the depth or byte limit, a
 * reserved prototype key, and a key that names raw card data. Answers `undefined` for a map with no members.
 */
export function normalizeJsonExtensions(
  raw: JsonExtensions | Record<string, unknown> | undefined,
  contextName = 'extensions',
): JsonExtensions | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`${contextName} must be a plain JSON object`);
  }
  const seen = new Set<object>([raw]);
  const out: Record<string, JsonValue> = {};
  let hasKeys = false;
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const key = k.trim();
    if (!key) throw new RangeError(`${contextName} keys must be non-empty`);
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
      throw new RangeError(`${contextName}["${key}"] is forbidden (reserved prototype key)`);
    }
    if (FORBIDDEN_EXTENSION_PCI_KEYS.has(key.toLowerCase())) {
      throw new RangeError(`${contextName}["${key}"] is forbidden (raw card credentials must never enter JSON extensions)`);
    }
    out[key] = normalizeJsonValue(v, `${contextName}["${key}"]`, 1, seen);
    hasKeys = true;
  }
  if (!hasKeys) return undefined;
  const bytes = utf8ByteLength(stableJson(out));
  if (bytes > MAX_EXTENSIONS_BYTES) {
    throw new RangeError(`${contextName} serialized size (${bytes} bytes) exceeds ${MAX_EXTENSIONS_BYTES} bytes`);
  }
  return out;
}

/** Shallow-merges two `JsonExtensions` maps. The overlay wins per key. */
export function mergeJsonExtensions(
  base: JsonExtensions | undefined,
  overlay: JsonExtensions | undefined,
  contextName = 'extensions',
): JsonExtensions | undefined {
  if (!base && !overlay) return undefined;
  return normalizeJsonExtensions({...base, ...overlay}, contextName);
}
