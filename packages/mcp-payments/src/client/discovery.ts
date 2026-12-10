/**
 * @file AP2 capability discovery and canonical tool contract hashing (`Ap2Capability`, `capabilityOf`,
 * `registerTools`, `listedToolContractHash`).
 */

import {createHash} from 'node:crypto';
import {
  CURRENCY,
  LANE_AP2_EXTENSION,
  LANE_AP2_VERSION,
  LANE_IDENTITY_CLAIMS_META,
  LANE_PRICE_ANNOTATION,
  LANE_TAGS_ANNOTATION,
} from '../definitions.js';
import {stableJson} from '../lib/json.js';
import type {Provider} from '../transport/providers.js';
import type {LaneClient} from './base.js';

/**
 * The AP2 capability object in wire form, with snake_case keys, that a merchant may declare under
 * `capabilities.experimental["lane/ap2"]`. `signing_jwks_uri` is URL text, and `accepted_processors` holds
 * processor client ids.
 */
export type Ap2Capability = {
  version: typeof LANE_AP2_VERSION;
  roles: ('merchant' | 'wallet' | 'processor')[];
  signing_mode: 'managed' | 'self_managed';
  signing_jwks_uri?: string;
  accepted_processors: string[];
  hosted_checkout_supported: boolean;
};

/**
 * Answers the AP2 capability of a merchant: the version `LANE_AP2_VERSION`, the `merchant` role, the signing
 * mode and JWKS URL, the issuer of the processor `provider` as the one accepted processor, and whether the processor
 * hosts a card form.
 */
export function buildAp2Capability(input: {signingMode: 'managed' | 'self_managed'; signingJwksUri?: string; provider: Provider}): Ap2Capability {
  return {
    version: LANE_AP2_VERSION,
    roles: ['merchant'],
    signing_mode: input.signingMode,
    ...(input.signingJwksUri ? {signing_jwks_uri: input.signingJwksUri} : {}),
    accepted_processors: input.provider.keys ? [input.provider.keys.issuer] : [],
    hosted_checkout_supported: input.provider.processor?.hostedCheckoutUrl !== undefined,
  };
}

/** A fixed tool price that a `lane/price` value declares: integer cents, zero or more, in `CURRENCY` (USD). */
export interface CentsPrice {
  cents: number;
  currency: typeof CURRENCY;
}

/** A tool price that the merchant sets at call time, in USD, with an optional minimum and maximum in integer cents. */
export interface DynamicPrice {
  dynamic: true;
  minCents?: number;
  maxCents?: number;
}

/** A validated `lane/price` value: fixed or dynamic. `assertLanePrice` produces it. */
export type LanePrice = CentsPrice | DynamicPrice;

/**
 * The fields of one tool that its contract hash covers, in local form: the resource URL as text, the name, the
 * description and the schemas, and the Lane tags, price, AP2 block and identity claims.
 */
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
 * A `ToolContractInput` in canonical form: schemas without `$schema`, tags and identity claims without repeats
 * and sorted, and the price validated. `canonicalToolContract` produces it.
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

function listedToolContract(resource: URL, listed: unknown): string | null {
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
  return `sha256:${createHash('sha256').update(stableJson(contract)).digest('hex')}`;
}

/**
 * Answers the contract hash of a listed tool, `sha256:` and 64 lowercase hex characters: the digest of the priced
 * contract when the tool declares `lane/price`, otherwise the digest of its resource, name, description and schemas.
 */
export function listedToolContractHash(resource: URL, listed: {name: string} & Record<string, unknown>): string {
  const declared = listedToolContract(resource, listed);
  if (declared) return declared;
  const canonical = stableJson({
    description: typeof listed.description === 'string' ? listed.description : '',
    inputSchema: listed.inputSchema ?? null,
    name: listed.name,
    outputSchema: listed.outputSchema ?? null,
    resource: resource.href,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** Answers the AP2 capability of the record: its signing mode and JWKS URL, and the processor of its provider. */
export function capabilityOf(client: LaneClient): Ap2Capability {
  return buildAp2Capability({
    signingMode: client.signer.mode,
    signingJwksUri: client.signer.signingJwksUri()?.href,
    provider: client.provider,
  });
}

/** Registers the contract hash of each listed tool in the registry of the record. */
export function registerTools(client: LaneClient, tools: readonly ({name: string} & Record<string, unknown>)[]): void {
  const hashes = tools.map((tool) => [tool.name, listedToolContractHash(client.merchant.resource, tool)] as const);
  for (const [name, hash] of hashes) client.toolContracts.register(name, hash);
}
