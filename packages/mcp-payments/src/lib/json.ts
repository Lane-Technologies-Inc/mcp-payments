/**
 * @file Canonical JSON text, JSON value types and validation of structured JSON `extensions` maps. Part of the `lib`
 * leaf; hashes, mandates, products and carts use them.
 */

import {MAX_EXTENSIONS_BYTES, MAX_EXTENSIONS_DEPTH} from '../definitions.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function jsonString(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new RangeError('a string has a lone surrogate');
  return JSON.stringify(value);
}

/** Deterministic RFC 8785 (JCS)-compatible canonical JSON serializer. */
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
 * Answers the RFC 8785 (JCS) canonical JSON text of a plain JSON value: object keys in UTF-16 code unit order, numbers
 * in the ECMAScript form, strings escaped as `JSON.stringify` does. Throws `TypeError` that names the path of a value
 * that is not plain JSON (a `Date`, a `Map`, a `Set`, a class instance, `undefined`, a hole in an array, a `bigint`, a
 * function, a symbol, a number that is not finite, or a string or key with a lone surrogate). The message never holds
 * the value.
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

/** A JSON scalar: a string, a finite number, a boolean or `null`. */
export type JsonPrimitive = string | number | boolean | null;
/** Any JSON value: a scalar, a read-only array or a read-only object of JSON values. */
export type JsonValue = JsonPrimitive | readonly JsonValue[] | {readonly [key: string]: JsonValue};

/**
 * Structured buyer- and processor-visible JSON data extensions (e.g.
 * `{ "com.acme.travel/v1": { origin: "SFO", destination: "JFK", seat: "12A" } }`).
 *
 * Unlike merchant-private `metadata` (which is always stripped before signing),
 * `extensions` travel inside `CartMandate`, `CartMandateProduct`, and Lane's store
 * so Lane Pay can parse them server-side and merchants can define products and carts freely.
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
 * Validates and clones a JSON data extensions map, enforcing JSON serializability,
 * depth/byte limits, and rejecting forbidden raw card credential keys.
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
    if (FORBIDDEN_EXTENSION_PCI_KEYS.has(key.toLowerCase())) {
      throw new RangeError(`${contextName}["${key}"] is forbidden (raw card credentials must never enter JSON extensions)`);
    }
    out[key] = normalizeJsonValue(v, `${contextName}["${key}"]`, 1, seen);
    hasKeys = true;
  }
  if (!hasKeys) return undefined;
  const bytes = Buffer.byteLength(stableJson(out), 'utf8');
  if (bytes > MAX_EXTENSIONS_BYTES) {
    throw new RangeError(`${contextName} serialized size (${bytes} bytes) exceeds ${MAX_EXTENSIONS_BYTES} bytes`);
  }
  return out;
}

/** Shallow-merges two validated `JsonExtensions` objects (overlay wins per namespace key). */
export function mergeJsonExtensions(
  base: JsonExtensions | undefined,
  overlay: JsonExtensions | undefined,
  contextName = 'extensions',
): JsonExtensions | undefined {
  if (!base && !overlay) return undefined;
  return normalizeJsonExtensions({...base, ...overlay}, contextName);
}
