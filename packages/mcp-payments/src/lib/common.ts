/**
 * @file Helpers that the whole SDK shares, such as URL checks, retry timing, header reads and MCP tool results.
 */

import {sha256Base64Url} from './web-crypto.js';

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True when `url` uses https, or http on `localhost`, `127.0.0.1` or `[::1]`. */
export const safeScheme = (url: URL): boolean => url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = IPV4_RE.exec(host);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (octets.some((n) => n > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isPrivateIpv4(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const zoneIdx = raw.indexOf('%');
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(t);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(t)) return null;
        out.push(Number.parseInt(t, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function isPrivateIpv6(g: readonly number[]): boolean {
  const g0 = g[0]!;
  const g1 = g[1]!;
  const g2 = g[2]!;
  const g3 = g[3]!;
  const g4 = g[4]!;
  const g5 = g[5]!;
  const g6 = g[6]!;
  const g7 = g[7]!;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    if (g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    if (g5 === 0xffff || g5 === 0) {
      return isPrivateIpv4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
    }
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  if (g0 === 0x2002) return isPrivateIpv4(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  return false;
}

/** True when `hostname` is an IPv4 or IPv6 literal. */
export function isIpLiteral(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) return true;
  return parseIpv4(host) !== null || host.includes(':');
}

/** Drops the trailing dots of a fully qualified host name. */
export function trimTrailingDots(host: string): string {
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46) end--;
  return host.slice(0, end);
}

/** True when `hostname` names localhost, a loopback/private/link-local/reserved IP, or a local-only suffix. */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = trimTrailingDots(hostname.toLowerCase());
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const v4 = parseIpv4(host);
  if (v4) return isPrivateIpv4(v4[0], v4[1], v4[2], v4[3]);
  if ((host.startsWith('[') && host.endsWith(']')) || host.includes(':')) {
    const inner = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const groups = parseIpv6Groups(inner);
    return groups === null || isPrivateIpv6(groups);
  }
  return false;
}

/**
 * Answers `url` when it is a canonical `URL` that `safeScheme` accepts, with no embedded credentials, query string or
 * fragment. Otherwise throws a `TypeError` that names the field `name`, also for a string.
 */
export function assertLaneUrl(name: string, url: URL): URL {
  if (!(url instanceof URL)) throw new TypeError(`Lane ${name} must be a URL; got ${typeof url}`);
  if (!safeScheme(url)) {
    throw new TypeError(`Lane ${name} must use https, or http on localhost; got ${url.protocol}//${url.host}`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError(`Lane ${name} must not contain credentials`);
  }
  if (url.search !== '' || url.hash !== '') {
    throw new TypeError(`Lane ${name} must not contain a query string or fragment`);
  }
  return url;
}

/** The retry rule of the SDK, with an exponential delay and jitter before each retry. */
export type Backoff = {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  random: () => number;
};

/** The default retry rule of the SDK. */
export const BACKOFF: Backoff = {maxRetries: 5, baseDelayMs: 50, maxDelayMs: 2000, jitterRatio: 0.25, random: Math.random};

/** How long one attempt of a Lane service call waits before it fails with `deadline_exceeded`. */
export const RPC_ATTEMPT_TIMEOUT_MS = 30_000;

/** Answers the delay before retry `attempt`, counted from 1. */
export function backoffDelayMs(attempt: number, b: Omit<Backoff, 'maxRetries'> = BACKOFF): number {
  const exp = Math.min(b.maxDelayMs, b.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(exp + (b.jitterRatio > 0 ? exp * b.jitterRatio * b.random() : 0));
}

/** True for an HTTP status that a retry can cure: 408, 429 and every 5xx. */
export const retryableStatus = (status: number): boolean => status === 408 || status === 429 || (status >= 500 && status <= 599);

/** Waits `ms` milliseconds without keeping the process alive. */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

/** Answers the base64url SHA-256 digest of `input`. */
export async function base64urlSha256(input: string | Uint8Array): Promise<string> {
  return sha256Base64Url(input);
}

/** Request headers as a Fetch `Headers` or a plain record. */
export type HeaderRecord =
  | {get(name: string): string | null}
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** Reads a header value case-insensitively. */
export function readHeader(headers: HeaderRecord, name: string): string | readonly string[] | undefined {
  if (typeof headers.get === 'function') {
    return (headers as {get(name: string): string | null}).get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  const key = Object.keys(record).find((k) => k.toLowerCase() === target);
  return key === undefined ? undefined : record[key];
}

/** An MCP `CallToolResult` that a paid tool returns to the agent. `isError` marks a failure. */
export type McpToolResult = {
  _meta?: Record<string, unknown>;
  content: {type: 'text'; text: string}[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/**
 * What a `lane.paidTool` or `lane.tool` handler may return. A string becomes one text block. A JSON object or array
 * becomes its JSON text, and an object is also attached as `structuredContent`.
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
 * Converts a `ToolReturn` into an `McpToolResult`. Throws `TypeError` for `null`, `undefined` or a value that JSON
 * cannot serialize.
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
