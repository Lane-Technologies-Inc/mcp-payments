/**
 * @file The headers and the client credentials that the SDK sends with every processor RPC.
 */

import {toBinary} from '@bufbuild/protobuf';
import type {Interceptor} from '@connectrpc/connect';
import {RESOURCE_HEADER} from '../definitions.js';
import {assertLaneUrl} from '../lib/common.js';

const HEADER_NAME = /^[a-zA-Z0-9-]+$/;

const LANE_CLIENT_ID_ENV = 'LANE_CLIENT_ID';
const LANE_CLIENT_SECRET_ENV = 'LANE_CLIENT_SECRET';

/** What a `RequestHeaders` function receives for each outbound RPC. */
export type RequestHeaderContext = {
  readonly service: string;
  readonly method: string;
  readonly path: string;
  readonly body: Uint8Array;
};

/**
 * The HTTP headers that the SDK adds to every processor RPC, as a map or as a function that it calls for each request.
 * An `undefined` value adds no header.
 */
export type RequestHeaders =
  | Readonly<Record<string, string | undefined>>
  | ((
      context: RequestHeaderContext,
    ) => Readonly<Record<string, string | undefined>> | Promise<Readonly<Record<string, string | undefined>>>);

function runtimeEnv(): Readonly<Record<string, string | undefined>> | undefined {
  const proc = (globalThis as {process?: {env?: Record<string, string | undefined>}}).process;
  return proc?.env;
}

function normalizeExplicitCredential(value: unknown, field: 'clientId' | 'clientSecret'): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  if (/[\r\n]/.test(value)) {
    throw new TypeError(`${field} must be a single-line string`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return trimmed;
}

function normalizeEnvCredential(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/[\r\n]/.test(value)) return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function checkCredentialPair(clientId: string | undefined, clientSecret: string | undefined): {
  clientId?: string;
  clientSecret?: string;
} {
  if (clientId === undefined && clientSecret === undefined) return {};
  if (clientId === undefined || clientSecret === undefined) {
    throw new TypeError(
      `clientId and clientSecret must be provided together (pass both or set ${LANE_CLIENT_ID_ENV} and ${LANE_CLIENT_SECRET_ENV})`,
    );
  }
  if (/[:\r\n]/.test(clientId)) {
    throw new TypeError('clientId must not contain ":" or line breaks');
  }
  if (/[\r\n]/.test(clientSecret)) {
    throw new TypeError('clientSecret must be a single-line string');
  }
  return {clientId, clientSecret};
}

/**
 * Answers `clientId` and `clientSecret`, each from `explicit`, else from the environment variable `LANE_CLIENT_ID` or
 * `LANE_CLIENT_SECRET`. Throws `TypeError` when a value is malformed or only one of the two is set. The message never
 * holds a secret.
 */
export function resolveEnvCredentials(
  explicit: {clientId?: string; clientSecret?: string},
  env?: Readonly<Record<string, string | undefined>> | null,
): {clientId?: string; clientSecret?: string} {
  const source = env === undefined ? runtimeEnv() : env === null ? undefined : env;
  const explicitId = normalizeExplicitCredential(explicit.clientId, 'clientId');
  const explicitSecret = normalizeExplicitCredential(explicit.clientSecret, 'clientSecret');
  const clientId = explicitId ?? normalizeEnvCredential(source?.[LANE_CLIENT_ID_ENV]);
  const clientSecret = explicitSecret ?? normalizeEnvCredential(source?.[LANE_CLIENT_SECRET_ENV]);
  return checkCredentialPair(clientId, clientSecret);
}

/** Require explicit Lane sandbox credentials before the CLI or a tool can run a trial. */
export function sandboxCredentials(clientId?: string, clientSecret?: string): boolean {
  return /^mcpc_[\w.-]+$/.test(clientId ?? '') && /^mcps_test_[\w.-]+$/.test(clientSecret ?? '');
}

/** Answers the HTTP Basic `Authorization` header of `clientId:clientSecret`. It works in Node, Edge and browsers. */
export function encodeBasicAuth(clientId: string, clientSecret: string): string {
  const checked = checkCredentialPair(
    normalizeExplicitCredential(clientId, 'clientId'),
    normalizeExplicitCredential(clientSecret, 'clientSecret'),
  );
  const bytes = new TextEncoder().encode(`${checked.clientId!}:${checked.clientSecret!}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  if (typeof btoa === 'function') return `Basic ${btoa(binary)}`;
  const buf = (globalThis as {Buffer?: {from(data: Uint8Array): {toString(enc: string): string}}}).Buffer;
  if (buf) return `Basic ${buf.from(bytes).toString('base64')}`;
  throw new TypeError('Basic auth encoding requires btoa or Buffer');
}

function normalizeHeaderEntries(raw: unknown): readonly (readonly [string, string])[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('headers must be a plain object mapping header names to strings');
  }
  const entries: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined) continue;
    const trimmedName = name.trim();
    if (!HEADER_NAME.test(trimmedName)) {
      throw new TypeError('headers contains an invalid HTTP header name');
    }
    if (typeof value !== 'string' || /[\r\n]/.test(value)) {
      throw new TypeError(`headers["${trimmedName}"] must be a single-line string`);
    }
    entries.push([trimmedName.toLowerCase(), value]);
  }
  return entries;
}

/**
 * Answers the interceptor that adds to every outbound RPC the Basic `authorization` of `clientId` and `clientSecret`,
 * the `x-lane-resource` of `resource`, and then `headers`, which can override both. Throws `TypeError` for a malformed
 * input. The message never holds a header value or a secret.
 */
export function buildHeadersInterceptor(options: {
  clientId?: string;
  clientSecret?: string;
  resource?: URL;
  headers?: RequestHeaders;
}): Interceptor {
  const credentials = checkCredentialPair(
    normalizeExplicitCredential(options.clientId, 'clientId'),
    normalizeExplicitCredential(options.clientSecret, 'clientSecret'),
  );
  const basicAuth =
    credentials.clientId !== undefined && credentials.clientSecret !== undefined
      ? encodeBasicAuth(credentials.clientId, credentials.clientSecret)
      : undefined;
  const resourceHref = options.resource !== undefined ? assertLaneUrl('resource', options.resource).href : undefined;
  const {headers} = options;

  if (headers !== undefined && typeof headers !== 'function') {
    const staticEntries = normalizeHeaderEntries(headers);
    return (next) => (req) => {
      if (basicAuth !== undefined) req.header.set('authorization', basicAuth);
      if (resourceHref !== undefined) req.header.set(RESOURCE_HEADER, resourceHref);
      for (const [name, value] of staticEntries) {
        req.header.set(name, value);
      }
      return next(req);
    };
  }

  if (typeof headers === 'function') {
    const needsContext = headers.length > 0;
    return (next) => async (req) => {
      if (basicAuth !== undefined) req.header.set('authorization', basicAuth);
      if (resourceHref !== undefined) req.header.set(RESOURCE_HEADER, resourceHref);
      const context: RequestHeaderContext = {
        service: req.service.typeName,
        method: req.method.name,
        path: `/${req.service.typeName}/${req.method.name}`,
        body: needsContext && !req.stream ? toBinary(req.method.input, req.message) : new Uint8Array(),
      };
      const resolved = await headers(context);
      for (const [name, value] of normalizeHeaderEntries(resolved)) {
        req.header.set(name, value);
      }
      return next(req);
    };
  }

  return (next) => (req) => {
    if (basicAuth !== undefined) req.header.set('authorization', basicAuth);
    if (resourceHref !== undefined) req.header.set(RESOURCE_HEADER, resourceHref);
    return next(req);
  };
}
