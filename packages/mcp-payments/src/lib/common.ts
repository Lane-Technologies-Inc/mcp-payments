/**
 * @file Shared primitives of the `lib` leaf: URL scheme checks, retry backoff, SHA-256 digests and the MCP tool
 * result shape.
 */

import {createHash} from 'node:crypto';

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True when `url` uses https, or http on `localhost`, `127.0.0.1` or `[::1]`. */
export const safeScheme = (url: URL): boolean => url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));

/**
 * Answers `url` when it is a `URL` that uses https, or http on `localhost`, `127.0.0.1` or `[::1]`. Throws a
 * `TypeError` that names the field `name` otherwise, also for a string.
 */
export function assertLaneUrl(name: string, url: URL): URL {
  if (!(url instanceof URL)) throw new TypeError(`Lane ${name} must be a URL; got ${typeof url}`);
  if (!safeScheme(url)) {
    throw new TypeError(`Lane ${name} must use https, or http on localhost; got ${url.protocol}//${url.host}`);
  }
  return url;
}

/** The retry rule of the SDK: how often a failed attempt is retried, and the exponential delay with jitter before each retry. */
export type Backoff = {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  random: () => number;
};

/** The default retry rule: five retries, from 50 ms doubling up to 2 s, plus up to 25 % jitter. */
export const BACKOFF: Backoff = {maxRetries: 5, baseDelayMs: 50, maxDelayMs: 2000, jitterRatio: 0.25, random: Math.random};

/** How long one attempt of a Lane service call waits for its answer before it fails with `deadline_exceeded`: 30 s. */
export const RPC_ATTEMPT_TIMEOUT_MS = 30_000;

/** Answers the delay before retry `attempt` (1-based). */
export function backoffDelayMs(attempt: number, b: Omit<Backoff, 'maxRetries'> = BACKOFF): number {
  const exp = Math.min(b.maxDelayMs, b.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(exp + (b.jitterRatio > 0 ? exp * b.jitterRatio * b.random() : 0));
}

/** True for an HTTP status that a retry can cure: 408, 429 and every 5xx. */
export const retryableStatus = (status: number): boolean => status === 408 || status === 429 || (status >= 500 && status <= 599);

/** Waits `ms` milliseconds without keeping the process alive. */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/**
 * Answers the base64url SHA-256 digest of `input`; the SD-JWT helpers use it for disclosure digests and
 * `sd_hash`.
 */
export function base64urlSha256(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('base64url');
}

/** Header container accepted by webhook verification and MCP session resolution: Fetch `Headers` or a plain record. */
export type HeaderRecord =
  | {get(name: string): string | null}
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** Reads a header value case-insensitively from a Fetch `Headers`-like object or plain record. */
export function readHeader(headers: HeaderRecord, name: string): string | readonly string[] | undefined {
  if (typeof headers.get === 'function') {
    return (headers as {get(name: string): string | null}).get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === target);
  return key === undefined ? undefined : record[key];
}

/**
 * An MCP `CallToolResult` in local form: text content blocks, optional `structuredContent`, and `isError` for a
 * failure. A paid tool returns it to the agent.
 */
export type McpToolResult = {
  content: {type: 'text'; text: string}[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/**
 * Any value a `lane.paidTool` or `lane.tool` handler may return: a full `McpToolResult`, a plain string (wrapped into
 * one text block), or a plain JSON object or array (serialized to text and, for objects, attached as
 * `structuredContent`).
 */
export type ToolReturn = McpToolResult | string | Record<string, unknown> | readonly unknown[];

function isMcpToolResult(value: unknown): value is McpToolResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return false;
  return obj.content.every(
    (item) =>
      Boolean(item) &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (item as {type?: unknown}).type === 'text' &&
      typeof (item as {text?: unknown}).text === 'string',
  );
}

/**
 * Converts a `ToolReturn` (`McpToolResult`, `string`, plain object, or array) into an `McpToolResult`. Throws
 * `TypeError` for `null`, `undefined`, or non-JSON-serializable values.
 */
export function normalizeToolResult(value: ToolReturn): McpToolResult {
  if (isMcpToolResult(value)) return value;
  if (typeof value === 'string') {
    return {content: [{type: 'text', text: value}]};
  }
  if (!value || typeof value !== 'object') {
    throw new TypeError(`tool handler must return an McpToolResult, string, or JSON object/array; got ${value === null ? 'null' : typeof value}`);
  }
  const text = JSON.stringify(value);
  if (text === undefined) {
    throw new TypeError('tool handler return value must be JSON-serializable');
  }
  if (Array.isArray(value)) {
    return {content: [{type: 'text', text}]};
  }
  return {
    content: [{type: 'text', text}],
    structuredContent: JSON.parse(text) as Record<string, unknown>,
  };
}
