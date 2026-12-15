/**
 * @file Outbound request headers and server client-credential interceptor (`RequestHeaders`, `RequestHeaderContext`,
 * `encodeBasicAuth`, `resolveEnvCredentials`, `buildHeadersInterceptor`) for `channelFor`, `createLanePayments`, and
 * `runConformance`.
 */

import {toBinary} from '@bufbuild/protobuf';
import type {Interceptor} from '@connectrpc/connect';
import {RESOURCE_HEADER} from '../definitions.js';
import {assertLaneUrl} from '../lib/common.js';

const HEADER_NAME = /^[a-zA-Z0-9-]+$/;

/** Environment variable read by `createLanePayments` when `clientId` is omitted. */
export const LANE_CLIENT_ID_ENV = 'LANE_CLIENT_ID';
/** Environment variable read by `createLanePayments` when `clientSecret` is omitted. */
export const LANE_CLIENT_SECRET_ENV = 'LANE_CLIENT_SECRET';

/** Metadata passed to a dynamic `RequestHeaders` function for each outbound Connect RPC. */
export type RequestHeaderContext = {
  readonly service: string;
  readonly method: string;
  readonly path: string;
  readonly body: Uint8Array;
};

/**
 * Custom HTTP headers attached to every outbound processor RPC: either a static header map or a sync/async function
 * evaluated per request. Entries with `undefined` values are omitted.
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
 * Resolves `clientId` and `clientSecret` from explicit config with automatic fallback to `LANE_CLIENT_ID` and
 * `LANE_CLIENT_SECRET` environment variables. Explicit values override environment variables. Throws `TypeError`
 * without echoing secret values when either input is malformed or only one half of the pair is present.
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

/** Encodes `clientId:clientSecret` as an HTTP Basic `Authorization` header value across Node, Edge, and browser runtimes. */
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
 * Validates `clientId` / `clientSecret`, optional `resource`, and `headers` and returns the Connect interceptor that
 * attaches them to every outbound RPC. When `clientId` and `clientSecret` are set, it sets
 * `authorization: Basic <base64(clientId:clientSecret)>`; when `resource` is set, it sets `x-lane-resource`;
 * `headers` runs afterwards so explicit headers can add custom metadata or override defaults. Throws `TypeError`
 * without echoing header or secret values when any input is malformed.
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
