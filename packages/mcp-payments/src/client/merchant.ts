/**
 * @file Merchant configuration (`MerchantConfig`, `MerchantConfigInput`, `MerchantConfigSource`, `merchantConfigFrom`).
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
   * Required unless a non-empty `resources` list is provided.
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
 * Immutable, validated merchant identity & resource configuration.
 *
 * Merchants declare their own canonical MCP resource URL(s) explicitly via `MerchantConfig.create(...)`
 * so `CartMandate.iss`, `OpenPaymentMandate.constraints.payment.allowed_payees`
 * and JWKS URLs are never derived from forgeable HTTP request headers (`Host` / `X-Forwarded-Host`).
 */
export class MerchantConfig {
  readonly resource: URL;
  readonly resources: readonly URL[];
  readonly merchantId?: string;
  readonly signingJwksUri?: URL;

  constructor(input: MerchantConfigInput) {
    if (!input || typeof input !== 'object') {
      throw new TypeError(
        "MerchantConfig requires an explicit resource URL (e.g. MerchantConfig.create({ resource: new URL('https://shop.example/mcp') }))",
      );
    }
    if (input.resources !== undefined && !Array.isArray(input.resources)) {
      throw new TypeError('merchant.resources must be an array of URLs');
    }
    const resources: URL[] = [];
    const add = (label: string, url: URL) => {
      const {href} = assertLaneUrl(label, url);
      if (!resources.some((r) => r.href === href)) resources.push(url);
    };
    if (input.resource !== undefined) add('merchant.resource', input.resource);
    input.resources?.forEach((r, i) => add(`merchant.resources[${i}]`, r));
    if (resources.length === 0) {
      throw new TypeError(
        'MerchantConfig requires at least one explicit resource URL (`resource` or non-empty `resources[]`)',
      );
    }

    this.resource = resources[0]!;
    this.resources = Object.freeze(resources);

    const trimmedMerchantId = input.merchantId?.trim();
    if (trimmedMerchantId) this.merchantId = trimmedMerchantId;

    if (input.signingJwksUri !== undefined) {
      this.signingJwksUri = assertLaneUrl('merchant.signingJwksUri', input.signingJwksUri);
    }

    Object.freeze(this);
  }

  static create(input: MerchantConfigInput): MerchantConfig {
    return new MerchantConfig(input);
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

/** Input fields read by `merchantConfigFrom` to build a validated `MerchantConfig`. */
export type MerchantConfigSource = {
  merchant?: MerchantConfig | MerchantConfigInput;
  resource?: URL;
  merchantId?: string;
  signingJwksUri?: URL;
};

/** True when `config` explicitly specifies at least one merchant resource URL via `resource` or `merchant`. */
export function hasExplicitResource(config: MerchantConfigSource): boolean {
  const {merchant, resource} = config;
  if (resource !== undefined) return true;
  if (merchant instanceof MerchantConfig) return true;
  if (!merchant) return false;
  return merchant.resource !== undefined || (Array.isArray(merchant.resources) && merchant.resources.length > 0);
}

/**
 * Builds the `MerchantConfig` of `createLanePayments` from `merchant` and the top-level `resource`, `merchantId` and
 * `signingJwksUri`. With a plain `merchant`, a `merchant` field wins over its top-level twin. With a `MerchantConfig`
 * instance, a top-level `resource` must be one of its resources, and a top-level `merchantId` or `signingJwksUri` must
 * equal its own; anything else throws `RangeError`. A top-level `resource` that names a different URL than a plain
 * `merchant` is refused. When no resource is specified, falls back to `defaultResource` if provided.
 */
export function merchantConfigFrom(config: MerchantConfigSource, defaultResource?: URL): MerchantConfig {
  const {merchant, resource, merchantId, signingJwksUri} = config;
  if (merchant instanceof MerchantConfig) {
    if (resource !== undefined && !merchant.hasResource(resource)) {
      throw new RangeError(
        `config.resource ("${resource.href}") is not listed in merchant.resources (${merchant.resources.map((r) => r.href).join(', ')})`,
      );
    }
    const id = merchantId?.trim() || undefined;
    if (id !== undefined && id !== merchant.merchantId) {
      throw new RangeError(`config.merchantId ("${id}") does not equal merchant.merchantId; set it on the MerchantConfig only`);
    }
    if (signingJwksUri !== undefined && assertLaneUrl('signingJwksUri', signingJwksUri).href !== merchant.signingJwksUri?.href) {
      throw new RangeError(`config.signingJwksUri ("${signingJwksUri.href}") does not equal merchant.signingJwksUri; set it on the MerchantConfig only`);
    }
    return merchant;
  }
  if (
    resource !== undefined &&
    merchant?.resource !== undefined &&
    assertLaneUrl('resource', resource).href !== assertLaneUrl('merchant.resource', merchant.resource).href
  ) {
    throw new RangeError(
      `conflicting resource URLs between config.resource ("${resource.href}") and merchant.resource ("${merchant.resource.href}")`,
    );
  }
  const resolvedResource = resource ?? (!hasExplicitResource(config) ? defaultResource : undefined);
  if (resolvedResource === undefined && merchant === undefined) {
    throw new TypeError(
      'createLanePayments requires an explicit merchant resource URL via `merchant: MerchantConfig.create({ resource })` or `resource` (resources are never derived from incoming HTTP request headers)',
    );
  }
  return new MerchantConfig({
    ...(resolvedResource !== undefined ? {resource: resolvedResource} : {}),
    ...(merchantId !== undefined ? {merchantId} : {}),
    ...(signingJwksUri !== undefined ? {signingJwksUri} : {}),
    ...Object.fromEntries(Object.entries(merchant ?? {}).filter(([, v]) => v !== undefined)),
  });
}
