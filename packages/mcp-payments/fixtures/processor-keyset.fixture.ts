import {createHash} from 'node:crypto';
import type {JSONWebKeySet} from 'jose';
import {assertLaneUrl} from '../src/lib/common.js';
import type {LaneKeyPair} from '../src/lib/crypto.js';
import {LANE_PROCESSOR} from '../src/transport/providers.js';
import {LANE_AP2_VERSION, ALLOWED_SIG_ALGS} from '../src/definitions.js';
import {exportPublicJwks} from '../src/lib/crypto.js';

export type ProcessorKeysetConfig = {
  clientId: string;
  name?: string;
  signing: LaneKeyPair | readonly LaneKeyPair[];
  jwksPath?: string;
  metadataPath?: string;
  jwksUri?: string;
  settlementEndpoint?: string;
  pciDssLevel?: number;
};

export type ProcessorKeyset = {
  readonly clientId: string;
  readonly jwksPath: string;
  readonly metadataPath: string;
  readonly jwksUri: string;
  metadataDocument(): Record<string, unknown>;
  jwksDocument(): Promise<JSONWebKeySet>;
};

function normalizePathname(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

export function createProcessorKeyset(config: ProcessorKeysetConfig): ProcessorKeyset {
  const clientUrl = assertLaneUrl('processor.clientId', new URL(config.clientId));
  const origin = clientUrl.origin;
  const jwksPath = normalizePathname(config.jwksPath ?? new URL(LANE_PROCESSOR.keys!.jwksUrl).pathname);
  const metadataPath = normalizePathname(config.metadataPath ?? new URL(LANE_PROCESSOR.keys!.issuer).pathname);
  const jwksUri = config.jwksUri
    ? assertLaneUrl('processor.jwksUri', new URL(config.jwksUri)).href
    : new URL(jwksPath, origin).href;
  const settlementEndpoint = config.settlementEndpoint
    ? assertLaneUrl('processor.settlementEndpoint', new URL(config.settlementEndpoint)).href
    : undefined;

  let cachedJwksPromise: Promise<JSONWebKeySet> | null = null;
  const jwksDocument = (): Promise<JSONWebKeySet> => {
    cachedJwksPromise ??= exportPublicJwks(config.signing);
    return cachedJwksPromise;
  };

  return {
    clientId: clientUrl.toString(),
    jwksPath,
    metadataPath,
    jwksUri,
    jwksDocument,
    metadataDocument() {
      return {
        client_id: clientUrl.toString(),
        ...(config.name ? {client_name: config.name} : {}),
        jwks_uri: jwksUri,
        ap2_version: LANE_AP2_VERSION,
        supported_algs: {
          sig: [...ALLOWED_SIG_ALGS],
        },
        ...(settlementEndpoint ? {settlement_endpoint: settlementEndpoint} : {}),
        ...(config.pciDssLevel !== undefined ? {pci_dss_level: config.pciDssLevel} : {}),
      };
    },
  };
}

export function processorDiscoveryHandler(
  keyset: ProcessorKeyset,
): (req: Request) => Promise<Response | null> {
  const jwksPath = normalizePathname(keyset.jwksPath);
  const metaPath = normalizePathname(keyset.metadataPath);

  return async (req) => {
    const path = normalizePathname(new URL(req.url).pathname);
    const isJwks = path === jwksPath;
    const isMeta = path === metaPath;
    if (!isJwks && !isMeta) return null;

    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
          'access-control-allow-headers': 'content-type, if-none-match',
        },
      });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response(null, {status: 405, headers: {allow: 'GET, HEAD, OPTIONS'}});
    }

    const doc = isJwks ? await keyset.jwksDocument() : keyset.metadataDocument();
    const body = JSON.stringify(doc, null, 2);
    const etag = `"sha256:${createHash('sha256').update(body).digest('hex')}"`;
    const inm = req.headers.get('if-none-match')?.trim();
    if (inm && (inm === etag || inm === `W/${etag}`)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          'cache-control': 'public, max-age=300',
          'access-control-allow-origin': '*',
        },
      });
    }

    return new Response(req.method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        'content-type': isJwks ? 'application/jwk-set+json' : 'application/json',
        etag,
        'cache-control': 'public, max-age=300',
        'access-control-allow-origin': '*',
      },
    });
  };
}
