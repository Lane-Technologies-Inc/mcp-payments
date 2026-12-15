/**
 * @file Merchant configuration (`MerchantConfig`, `MerchantConfigInput`, `merchantConfigFrom`).
 */

import {assertLaneUrl} from '../lib/common.js';

/**
 * The input of `MerchantConfig`: the merchant's resource URLs, its Lane merchant id and the URL of its signing key
 * set. The constructor checks each URL and refuses an input that names no resource.
 */
export type MerchantConfigInput = {
  /**
   * Primary canonical public MCP resource URL (e.g. `new URL('https://shop.example/mcp')`).
   * Used as `iss` on signed CartMandates/OrderConfirmations, `aud` on payment receipts, the payee an open
   * payment mandate must allow, and origin for JWKS URLs.
   *
   * Required unless a non-empty `resources` list is provided; when both are set it comes first.
   */
  resource?: URL;
  /**
   * Explicit allowlist of canonical public MCP resource URLs hosted by this merchant server
   * (e.g. `[new URL('https://shop.example/mcp'), new URL('https://shop.example/v2/mcp')]`).
   *
   * Incoming HTTP `Host` / `X-Forwarded-Host` headers are NEVER trusted to derive or mutate
   * merchant resources.
   */
  resources?: readonly URL[];
  /** Optional Lane merchant identifier (`mch_...`). */
  merchantId?: string;
  /**
   * Public URI of the signing JWKS where the merchant serves `exportPublicJwks(signingKeys)`. Only with
   * `signingKeys`: Lane publishes the key set of its own signer.
   */
  signingJwksUri?: URL;
};

/**
 * Immutable, validated merchant identity & resource configuration, built from the flat `resource`, `resources`,
 * `merchantId` and `signingJwksUri` of `createLanePayments`, so `CartMandate.iss`,
 * `OpenPaymentMandate.constraints.payment.allowed_payees` and JWKS URLs are never derived from forgeable HTTP request
 * headers (`Host` / `X-Forwarded-Host`).
 */
export class MerchantConfig {
  readonly resource: URL;
  readonly resources: readonly URL[];
  readonly merchantId?: string;
  readonly signingJwksUri?: URL;

  constructor(input: MerchantConfigInput) {
    if (!input || typeof input !== 'object') {
      throw new TypeError(
        "createLanePayments requires an explicit resource URL (e.g. resource: new URL('https://shop.example/mcp'))",
      );
    }
    if (input.resources !== undefined && !Array.isArray(input.resources)) {
      throw new TypeError('resources must be an array of URLs');
    }
    const resources: URL[] = [];
    const add = (label: string, url: URL) => {
      const {href} = assertLaneUrl(label, url);
      if (!resources.some((r) => r.href === href)) resources.push(url);
    };
    if (input.resource !== undefined) add('resource', input.resource);
    input.resources?.forEach((r, i) => add(`resources[${i}]`, r));
    if (resources.length === 0) {
      throw new TypeError(
        'createLanePayments requires at least one explicit resource URL (`resource` or non-empty `resources`); resources are never derived from incoming HTTP request headers',
      );
    }

    this.resource = resources[0]!;
    this.resources = Object.freeze(resources);

    const trimmedMerchantId = input.merchantId?.trim();
    if (trimmedMerchantId) this.merchantId = trimmedMerchantId;

    if (input.signingJwksUri !== undefined) {
      this.signingJwksUri = assertLaneUrl('signingJwksUri', input.signingJwksUri);
    }

    Object.freeze(this);
  }

  /** Answers true when `candidate` has the text of one of the configured resource URLs. */
  hasResource(candidate: URL): boolean {
    return this.resources.some((r) => r.href === candidate.href);
  }

  /**
   * Answers the configured resource URL with the text of `candidate`, or `this.resource` when `candidate` is omitted.
   * Throws `RangeError` for a URL that is not configured, so a forged host or resource fails closed.
   */
  resolveResource(candidate?: URL): URL {
    if (candidate === undefined) return this.resource;
    const found = this.resources.find((r) => r.href === assertLaneUrl('resource', candidate).href);
    if (!found) {
      throw new RangeError(
        `resource "${candidate.href}" is not in configured merchant.resources (${this.resources.map((r) => r.href).join(', ')})`,
      );
    }
    return found;
  }
}

/** True when `config` names a resource URL through `resource` or a non-empty `resources`. */
export function hasExplicitResource(config: Pick<MerchantConfigInput, 'resource' | 'resources'>): boolean {
  return config.resource !== undefined || (Array.isArray(config.resources) && config.resources.length > 0);
}

/**
 * Builds the `MerchantConfig` of `createLanePayments` from its flat `resource`, `resources`, `merchantId` and
 * `signingJwksUri`. A config that names no resource takes `defaultResource`.
 */
export function merchantConfigFrom(config: MerchantConfigInput, defaultResource?: URL): MerchantConfig {
  const {resource, resources, merchantId, signingJwksUri} = config;
  const fallback = hasExplicitResource(config) ? undefined : defaultResource;
  return new MerchantConfig({
    ...(resource !== undefined ? {resource} : fallback !== undefined ? {resource: fallback} : {}),
    ...(resources !== undefined ? {resources} : {}),
    ...(merchantId !== undefined ? {merchantId} : {}),
    ...(signingJwksUri !== undefined ? {signingJwksUri} : {}),
  });
}
