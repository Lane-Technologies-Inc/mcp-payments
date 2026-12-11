/**
 * @file Merchant configuration (`MerchantConfig`, `MerchantConfigInput`, `merchantConfigFrom`), `LanePaymentsConfig`,
 * `AcceptedProcessor` (`acceptedProcessorOf`), and `extending`.
 */

import type {JWK, JSONWebKeySet} from 'jose';
import type {ResolveCaller} from '../checkout/identities.js';
import {assertLaneUrl} from '../lib/common.js';
import type {LaneCryptoKey, LaneKeyPair} from '../lib/crypto.js';
import type {SignerConfig} from '../signer/signers.js';
import type {ServiceAuthConfig} from '../transport/auth.js';
import type {LaneIntegrationConfig} from '../transport/lane.js';
import type {Provider} from '../transport/providers.js';
import type {WebhooksConfig} from '../webhooks/verify-webhook.js';
import type {PaymentMethodRail, SavePaymentMethodMode} from '../lib/proto.js';

/** Resolves the default shared cart id for a tool call from the request context and tool arguments. */
export type ResolveCart<Ctx = unknown> = (
  ctx: Ctx,
  args?: unknown,
) => string | null | undefined | Promise<string | null | undefined>;

/**
 * The config of `createLanePayments`. It names the merchant, the processor, the authentication method for that
 * processor, the wallets and one way to sign. The processor fixes the rest: the store, the issuer keys and the hosted
 * checkout.
 */
export type LanePaymentsConfig<Ctx = unknown> = {
  /**
   * Authentication method for calling the processor service (`bearer_api_key`, `api_key_header`, `basic`,
   * `bearer_token`, `oauth2_client_credentials`, `hmac_sha256`, `mtls`, or `none`). Required whenever
   * `provider.authScheme` requires credentials (such as the default `LANE_PROCESSOR`).
   */
  auth?: ServiceAuthConfig;
  /** The processor to call: a processor entry of `defineProvider`. Default: `LANE_PROCESSOR`. */
  provider?: Provider;
  /**
   * The wallets whose approval tool a `payment_required` handoff may name: wallet entries of `defineProvider`, each
   * with its own tool. `requirePayment` refuses a handoff that names another tool. Default: `[LANE_WALLET]`.
   */
  wallets?: readonly Provider[];
  /**
   * The merchant identity and resources (`MerchantConfig.create({resource, resources?, ...})`). Declare the resource
   * here or in `resource`; the SDK never derives it from a request header.
   */
  merchant?: MerchantConfig | MerchantConfigInput;
  /** The Lane merchant id (`mch_...`), merged into `merchant`. With Lane's signer, it names the key set Lane publishes for the merchant. */
  merchantId?: string;
  /**
   * Optional Lane-specific integration settings (such as a server `clientId` from the Lane Console to isolate
   * catalogs, carts, and checkouts across multiple MCP servers sharing one company API key). Not required for the
   * library to function with Lane or with any other payment processor, merchant host, or wallet.
   */
  lane?: LaneIntegrationConfig;
  /**
   * The public URL where the merchant serves `exportPublicJwks(signingKeys)`, merged into `merchant`. Only with
   * `signingKeys`; with any other signer `createLanePayments` refuses it. Default: `MERCHANT_SIGNING_JWKS_PATH` on
   * the origin of the resource.
   */
  signingJwksUri?: URL;
  /** The canonical public MCP resource URL, merged into `merchant`. Required unless `merchant` names one. */
  resource?: URL;
  /**
   * The merchant's signing key pairs; the SDK signs with them in the merchant process. Index 0 signs; every pair stays
   * published, so a rotation needs no downtime. Do not combine with `signer`.
   */
  signingKeys?: LaneKeyPair | readonly LaneKeyPair[];
  /**
   * The merchant's signing hook, for a key that the SDK never holds. The SDK builds each JWS and calls only
   * `signer.sign`. Do not combine with `signingKeys`. With neither, Lane signs.
   */
  signer?: SignerConfig;
  /** Answers the authenticated caller of a tool call from the merchant's request context. */
  resolveCaller?: ResolveCaller<Ctx>;
  /** Optional default shared cart id resolver for `lane.tool` and shared-cart `lane.paidTool` handlers. */
  resolveCart?: ResolveCart<Ctx>;
  /** A `fetch` to use in place of the global one for every request to the processor. */
  fetchImpl?: typeof fetch;
  /**
   * The payment rails the handoff offers, sent on each `requirePayment` that names none. Default: `['wallet',
   * 'hosted_card']`; `['wallet']` drops the hosted card form.
   */
  paymentMethods?: readonly PaymentMethodRail[];
  /** Whether the hosted checkout offers to save the card, sent on each `requirePayment` that names none. Default: `optional`. */
  savePaymentMethod?: SavePaymentMethodMode;
  /** The signing secrets of the merchant's webhook endpoints and their handlers, for `lane.webhooks`. */
  webhooks?: WebhooksConfig;
};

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

/**
 * Builds the `MerchantConfig` of `createLanePayments` from `merchant` and the top-level `resource`, `merchantId` and
 * `signingJwksUri`. With a plain `merchant`, a `merchant` field wins over its top-level twin. With a `MerchantConfig`
 * instance, a top-level `resource` must be one of its resources, and a top-level `merchantId` or `signingJwksUri` must
 * equal its own; anything else throws `RangeError`. A top-level `resource` that names a different URL than a plain
 * `merchant` is refused, and so is a config that names no resource.
 */
export function merchantConfigFrom(
  config: Pick<LanePaymentsConfig, 'merchant' | 'resource' | 'merchantId' | 'signingJwksUri'>,
): MerchantConfig {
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
  if (resource === undefined && merchant === undefined) {
    throw new TypeError(
      'createLanePayments requires an explicit merchant resource URL via `merchant: MerchantConfig.create({ resource })` or `resource` (resources are never derived from incoming HTTP request headers)',
    );
  }
  return new MerchantConfig({
    ...(resource !== undefined ? {resource} : {}),
    ...(merchantId !== undefined ? {merchantId} : {}),
    ...(signingJwksUri !== undefined ? {signingJwksUri} : {}),
    ...Object.fromEntries(Object.entries(merchant ?? {}).filter(([, v]) => v !== undefined)),
  });
}

/**
 * Answers `value` when it is an instance of `base`, else throws a `TypeError` that names `field` and the base class.
 * `createLanePayments` and the engine assembly use it to refuse a store, an exporter, a wallet or a processor client
 * that does not extend its base class.
 */
export function extending<T>(field: string, value: unknown, base: abstract new (...args: never[]) => T): T {
  if (value instanceof base) return value;
  throw new TypeError(`createLanePayments: \`${field}\` must extend ${base.name}`);
}

/**
 * A processor that a cart mandate accepts. `clientId` is the client id that the cart lists in `accepted_processors`.
 * The engine verifies the processor's receipts with `publicKey`, else `jwks`, else the key set at `jwksUri`, else the
 * key set that the metadata at `clientId` names.
 */
export type AcceptedProcessor = {
  clientId: string;
  name?: string;
  jwksUri?: URL;
  jwks?: JSONWebKeySet;
  publicKey?: LaneCryptoKey | JWK;
};

/**
 * Answers the accepted processor of the processor `provider`: its issuer as the client id, its display name and its
 * key set. Throws `TypeError` for a provider with no keys.
 */
export function acceptedProcessorOf(provider: Provider): AcceptedProcessor {
  if (!provider.keys) throw new TypeError(`provider "${provider.id}" names no keys`);
  return {clientId: provider.keys.issuer, name: provider.displayName, jwksUri: new URL(provider.keys.jwksUrl)};
}
