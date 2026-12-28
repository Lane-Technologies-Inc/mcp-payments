/**
 * @file The AP2 capability that a merchant may declare, and the contract hash of a listed tool.
 */

import {
  CURRENCY,
  LANE_AP2_EXTENSION,
  LANE_AP2_VERSION,
  LANE_IDENTITY_CLAIMS_META,
  LANE_PRICE_ANNOTATION,
  LANE_TAGS_ANNOTATION,
} from '../definitions.js';
import {stableJson} from '../lib/json.js';
import {sha256Hex} from '../lib/web-crypto.js';
import type {Provider} from '../transport/providers.js';
import type {LaneClient} from './base.js';

/**
 * The AP2 capability in wire form that a merchant may declare under `capabilities.experimental["lane/ap2"]`.
 * `signing_jwks_uri` is URL text, and `accepted_processors` holds processor issuers.
 */
export type Ap2Capability = {
  version: typeof LANE_AP2_VERSION;
  roles: ('merchant' | 'wallet' | 'processor')[];
  signing_mode: 'managed' | 'self_managed';
  signing_jwks_uri?: string;
  accepted_processors: string[];
  hosted_checkout_supported: boolean;
};

function buildAp2Capability(input: {signingMode: 'managed' | 'self_managed'; signingJwksUri?: string; provider: Provider}): Ap2Capability {
  return {
    version: LANE_AP2_VERSION,
    roles: ['merchant'],
    signing_mode: input.signingMode,
    ...(input.signingJwksUri ? {signing_jwks_uri: input.signingJwksUri} : {}),
    accepted_processors: input.provider.keys ? [input.provider.keys.issuer] : [],
    hosted_checkout_supported: input.provider.processor?.hostedCheckoutUrl !== undefined,
  };
}

/** A fixed `lane/price` in USD, as integer cents of zero or more. */
interface CentsPrice {
  cents: number;
  currency: typeof CURRENCY;
}

/** A `lane/price` that the merchant sets at call time, in USD, with optional bounds in integer cents. */
interface DynamicPrice {
  dynamic: true;
  minCents?: number;
  maxCents?: number;
}

/** A validated `lane/price` value: fixed or dynamic. `assertLanePrice` produces it. */
type LanePrice = CentsPrice | DynamicPrice;

/** The fields of one tool that its contract hash covers. */
interface ToolContractInput {
  resource: string;
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  laneTags?: readonly string[];
  lanePrice: unknown;
  laneAp2?: unknown;
  laneIdentityClaims?: readonly string[];
}

/**
 * A `ToolContractInput` in canonical form: schemas without `$schema`, sorted unique tags and identity claims, and a
 * validated price.
 */
interface CanonicalToolContract {
  resource: string;
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema: unknown;
  laneTags: string[];
  lanePrice: LanePrice;
  laneAp2?: unknown;
  laneIdentityClaims?: string[];
}

function assertUsd(p: Record<string, unknown>): void {
  if (p.currency !== undefined && p.currency !== CURRENCY) throw new RangeError('lane/price currency must be USD');
}

function assertDynamicPrice(p: Record<string, unknown>): DynamicPrice {
  for (const k of ['minCents', 'maxCents'] as const) {
    const v = p[k];
    if (v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v < 0)) {
      throw new RangeError(`lane/price ${k} must be a non-negative integer`);
    }
  }
  const min = p.minCents as number | undefined;
  const max = p.maxCents as number | undefined;
  if (min !== undefined && max !== undefined && min > max) {
    throw new RangeError('lane/price minCents must not exceed maxCents');
  }
  return {
    dynamic: true,
    ...(min !== undefined ? {minCents: min} : {}),
    ...(max !== undefined ? {maxCents: max} : {}),
  };
}

function assertLanePrice(price: unknown): LanePrice {
  if (!price || typeof price !== 'object' || Array.isArray(price)) throw new RangeError('lane/price must be an object');
  const p = price as Record<string, unknown>;
  assertUsd(p);
  if (p.dynamic === true) return assertDynamicPrice(p);
  if ('cents' in p) {
    if (typeof p.cents !== 'number' || !Number.isInteger(p.cents) || p.cents < 0) {
      throw new RangeError('lane/price cents must be a non-negative integer');
    }
    return {cents: p.cents, currency: CURRENCY};
  }
  throw new RangeError('lane/price names no cents or dynamic price');
}

function publishedForm(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema ?? null;
  const {$schema: _dialect, ...rest} = schema as Record<string, unknown>;
  return rest;
}

function canonicalToolContract(input: ToolContractInput): CanonicalToolContract {
  for (const field of ['resource', 'name'] as const) {
    if (typeof input[field] !== 'string' || input[field] === '') {
      throw new TypeError(`tool contract ${field} must be a non-empty string`);
    }
  }
  if (typeof input.description !== 'string') throw new TypeError('tool contract description must be a string');
  return {
    resource: input.resource,
    name: input.name,
    description: input.description,
    inputSchema: publishedForm(input.inputSchema),
    outputSchema: publishedForm(input.outputSchema),
    laneTags: [...new Set(input.laneTags ?? [])].sort(),
    lanePrice: assertLanePrice(input.lanePrice),
    ...(input.laneAp2 !== undefined ? {laneAp2: input.laneAp2} : {}),
    ...(input.laneIdentityClaims !== undefined && input.laneIdentityClaims.length > 0
      ? {laneIdentityClaims: [...new Set(input.laneIdentityClaims)].sort()}
      : {}),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function laneField(tool: Record<string, unknown>, key: string): unknown {
  for (const part of ['_meta', 'annotations'] as const) {
    const block = tool[part];
    if (isRecord(block) && key in block) return block[key];
  }
  return undefined;
}

function stringListOf(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((t): t is string => typeof t === 'string' && t !== '');
  if (typeof raw === 'string') return raw.split(/\s+/).filter(Boolean);
  return [];
}

function listedToolContractJson(resource: URL, listed: unknown): string | null {
  const tool: unknown = JSON.parse(
    JSON.stringify(listed ?? null, (_key, v: unknown) => {
      if (typeof v === 'number' && !Number.isFinite(v)) throw new RangeError('JSON has no NaN or Infinity');
      return v;
    }),
  );
  if (!isRecord(tool) || typeof tool.name !== 'string' || tool.name === '') {
    throw new TypeError('a listed tool has no name');
  }
  const price = laneField(tool, LANE_PRICE_ANNOTATION);
  if (price === undefined) return null;
  const ap2 = laneField(tool, LANE_AP2_EXTENSION);
  const identityClaims = stringListOf(laneField(tool, LANE_IDENTITY_CLAIMS_META));
  const contract = canonicalToolContract({
    resource: resource.href,
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema ?? null,
    laneTags: stringListOf(laneField(tool, LANE_TAGS_ANNOTATION)),
    lanePrice: price,
    ...(ap2 !== undefined ? {laneAp2: ap2} : {}),
    ...(identityClaims.length > 0 ? {laneIdentityClaims: identityClaims} : {}),
  });
  return stableJson(contract);
}

/**
 * Answers the canonical JSON text covered by the contract hash of a listed tool, validating its `lane/price` and
 * schemas synchronously so registration wrappers fail fast.
 */
export function listedToolContractText(resource: URL, listed: {name: string} & Record<string, unknown>): string {
  const declared = listedToolContractJson(resource, listed);
  if (declared !== null) return declared;
  return stableJson({
    description: typeof listed.description === 'string' ? listed.description : '',
    inputSchema: listed.inputSchema ?? null,
    name: listed.name,
    outputSchema: listed.outputSchema ?? null,
    resource: resource.href,
  });
}

/**
 * Answers the contract hash of a listed tool, `sha256:` and 64 lowercase hex characters. It covers the priced contract
 * when the tool declares `lane/price`, otherwise the resource, name, description and schemas.
 */
export async function listedToolContractHash(resource: URL, listed: {name: string} & Record<string, unknown>): Promise<string> {
  return `sha256:${await sha256Hex(listedToolContractText(resource, listed))}`;
}

/** Answers the AP2 capability of the client's merchant. */
export function capabilityOf(client: LaneClient): Ap2Capability {
  return buildAp2Capability({
    signingMode: client.signer.mode,
    signingJwksUri: client.signer.signingJwksUri()?.href,
    provider: client.provider,
  });
}
