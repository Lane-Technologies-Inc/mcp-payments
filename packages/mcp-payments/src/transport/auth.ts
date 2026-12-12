/**
 * @file Outbound request headers and API key interceptor (`RequestHeaders`, `RequestHeaderContext`,
 * `buildHeadersInterceptor`) for `channelFor`, `createLanePayments`, and `runConformance`.
 */

import {toBinary} from '@bufbuild/protobuf';
import type {Interceptor} from '@connectrpc/connect';

const HEADER_NAME = /^[a-zA-Z0-9-]+$/;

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

function normalizeApiKey(apiKey: string | undefined): string | undefined {
  if (apiKey === undefined) return undefined;
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new TypeError('apiKey must be a non-empty string');
  }
  return apiKey.trim();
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
 * Validates `apiKey` and `headers` and returns the Connect interceptor that attaches them to every outbound RPC.
 * `apiKey` sets `authorization: Bearer <apiKey>`; `headers` runs afterwards so explicit headers can add custom
 * metadata (such as `x-lane-client-id` or `x-api-key`) or override `authorization`. Throws `TypeError` without
 * echoing header or key values when either input is malformed.
 */
export function buildHeadersInterceptor(options: {
  apiKey?: string;
  headers?: RequestHeaders;
}): Interceptor {
  const apiKey = normalizeApiKey(options.apiKey);
  const {headers} = options;

  if (headers !== undefined && typeof headers !== 'function') {
    const staticEntries = normalizeHeaderEntries(headers);
    return (next) => (req) => {
      if (apiKey !== undefined) req.header.set('authorization', `Bearer ${apiKey}`);
      for (const [name, value] of staticEntries) {
        req.header.set(name, value);
      }
      return next(req);
    };
  }

  if (typeof headers === 'function') {
    const needsContext = headers.length > 0;
    return (next) => async (req) => {
      if (apiKey !== undefined) req.header.set('authorization', `Bearer ${apiKey}`);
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
    if (apiKey !== undefined) req.header.set('authorization', `Bearer ${apiKey}`);
    return next(req);
  };
}
