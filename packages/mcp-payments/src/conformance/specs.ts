/**
 * @file Conformance domain/service metadata, check catalogs (protocol and SDK smoke), target filters, and auth
 * scheme inference for `mcp_payments.processor.v1`.
 */

import type {LaneKeyPair} from '../lib/crypto.js';
import type {ServiceAuthConfig} from '../transport/auth.js';
import type {ChannelOptions} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import {MERCHANT_SERVICES, PAYMENT_PROCESSOR_SERVICES, PROCESSOR_SERVICES, WALLET_SERVICES} from '../transport/services.js';

/** The three proto domains of `mcp_payments.processor.v1`. */
export type ConformanceDomain = 'merchant' | 'payment_processor' | 'wallet';

/** The ordered list of protocol domains supported by the conformance suite. */
export const CONFORMANCE_DOMAINS: readonly ConformanceDomain[] = Object.freeze([
  'merchant',
  'payment_processor',
  'wallet',
]);

/** Metadata describing one `mcp_payments.processor.v1` service targeted by conformance checks. */
export type ConformanceServiceInfo = {
  readonly name: string;
  readonly typeName: string;
  readonly domain: ConformanceDomain;
};

const domainOf = (typeName: string): ConformanceDomain => {
  if (Object.values(MERCHANT_SERVICES).some((s) => s.typeName === typeName)) return 'merchant';
  if (Object.values(PAYMENT_PROCESSOR_SERVICES).some((s) => s.typeName === typeName)) return 'payment_processor';
  if (Object.values(WALLET_SERVICES).some((s) => s.typeName === typeName)) return 'wallet';
  throw new RangeError(`unknown service "${typeName}"`);
};

/** All 13 `mcp_payments.processor.v1` services with their short names, fully-qualified type names, and domains. */
export const CONFORMANCE_SERVICES: readonly ConformanceServiceInfo[] = Object.freeze(
  Object.values(PROCESSOR_SERVICES).map((s) =>
    Object.freeze({
      name: s.name,
      typeName: s.typeName,
      domain: domainOf(s.typeName),
    }),
  ),
);

/** The result of one check: `unsupported` when the target does not declare a service that the check needs. */
export type ConformanceStatus = 'passed' | 'failed' | 'unsupported';

/** One check and its result, with the reason of a failure or skip. */
export type ConformanceCheck = {name: string; status: ConformanceStatus; detail?: string};

/** Static description of one conformance or smoke check: its name, domain, required services, and contract summary. */
export type ConformanceCheckSpec = {
  readonly name: string;
  readonly domain: ConformanceDomain | 'common' | 'smoke';
  readonly services: readonly string[];
  readonly description: string;
};

/** Aggregated conformance summary returned by `runServiceConformance` and `runSmokeChecks`. */
export type ConformanceReport = {
  readonly ok: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly unsupported: number;
  readonly services: readonly string[];
  readonly checks: readonly ConformanceCheck[];
};

/**
 * The options of `runConformance`: the channel options (`auth` and optional `fetchImpl`), optional `refusedAuth`
 * credentials expected to fail authentication, optional merchant `resource`, optional merchant `signingKeys`,
 * optional `walletKey`, optional `services` or `domain` filter to verify a subset of services, and an optional
 * `openDispute` callback for in-process dispute proof-hash attribution checks.
 */
export type ConformanceOptions = ChannelOptions & {
  refusedAuth?: ServiceAuthConfig;
  resource?: URL;
  signingKeys?: LaneKeyPair | readonly LaneKeyPair[];
  walletKey?: LaneKeyPair;
  services?: readonly string[];
  domain?: ConformanceDomain | 'all';
  openDispute?: (checkoutId: string) => string | Promise<string>;
};

/**
 * Options for `runServiceConformance`: either a full `provider` or a lightweight endpoint target (`baseUrl` plus
 * `services` and/or `domain`), along with any `ConformanceOptions`.
 */
export type ServiceConformanceOptions = ConformanceOptions & {
  provider?: Provider;
  baseUrl?: string | URL;
  authScheme?: 'bearer_api_key' | 'api_key_header' | 'basic' | 'oauth2_client_credentials' | 'hmac_sha256' | 'mtls' | 'none';
  apiVersion?: string;
  apiVersionHeader?: string;
  issuer?: string;
  jwksUrl?: string;
};

/** Canonical protobuf service type names for all 13 `mcp_payments.processor.v1` services. */
export const SERVICE_IDS = Object.freeze({
  cart: PROCESSOR_SERVICES.cart.typeName,
  catalog: PROCESSOR_SERVICES.catalog.typeName,
  checkout: PROCESSOR_SERVICES.checkout.typeName,
  billing: PROCESSOR_SERVICES.billing.typeName,
  identity: PROCESSOR_SERVICES.identity.typeName,
  paymentMethod: PROCESSOR_SERVICES.paymentMethod.typeName,
  dispute: PROCESSOR_SERVICES.dispute.typeName,
  mandateSigning: PROCESSOR_SERVICES.mandateSigning.typeName,
  processorSession: PROCESSOR_SERVICES.processorSession.typeName,
  processorBilling: PROCESSOR_SERVICES.processorBilling.typeName,
  buyerVault: PROCESSOR_SERVICES.buyerVault.typeName,
  processorDispute: PROCESSOR_SERVICES.processorDispute.typeName,
  wallet: PROCESSOR_SERVICES.wallet.typeName,
});

/** Static specs for the 34 protocol conformance checks in execution order. */
export const STATIC_CHECK_SPECS: readonly ConformanceCheckSpec[] = Object.freeze([
  ...CONFORMANCE_SERVICES.map((s) =>
    Object.freeze({
      name: `rpcs.${s.name}`,
      domain: s.domain,
      services: Object.freeze([s.typeName]),
      description: `Every RPC of ${s.name} answers a protobuf response with a defined outcome (answer or refusal).`,
    }),
  ),
  Object.freeze({
    name: 'unauthenticated',
    domain: 'common' as const,
    services: Object.freeze([]),
    description: 'Calls with refused credentials fail with Connect Code.Unauthenticated.',
  }),
  Object.freeze({
    name: 'catalog.round_trip',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.catalog]),
    description: 'CatalogService supports create, get, update, list, sync (including DiscountProduct), and archive.',
  }),
  Object.freeze({
    name: 'cart.round_trip',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.cart]),
    description: 'CartService supports adding, reading, removing, and clearing cart lines.',
  }),
  Object.freeze({
    name: 'cart.conflicting_lines',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.cart]),
    description: 'CartService refuses conflicting price shapes for the same product_id with ap2_cart_lines_conflict.',
  }),
  Object.freeze({
    name: 'cart.idempotent_add',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.cart]),
    description: 'CartService deduplicates AddCartLine calls sharing an idempotency_key.',
  }),
  Object.freeze({
    name: 'cart.discount_rules',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.cart]),
    description: 'CartService applies DiscountProduct discounts to target lines and refuses invalid discount attachments.',
  }),
  Object.freeze({
    name: 'cart.frozen',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.cart, SERVICE_IDS.checkout]),
    description: 'Opening a checkout freezes its session cart so later cart mutations return ap2_cart_frozen.',
  }),
  Object.freeze({
    name: 'checkout.lifecycle',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.cart, SERVICE_IDS.checkout]),
    description: 'CheckoutService opens, reads, lists mandates/graph, cancels, and returns empty read for unknown checkouts.',
  }),
  Object.freeze({
    name: 'billing.validation',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.billing]),
    description: 'BillingService returns structured refusals for unknown checkouts across charge, batch, and subscription RPCs.',
  }),
  Object.freeze({
    name: 'identity.round_trip',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.identity]),
    description: 'IdentityService lists identities, returns not_found for unknown buyers, and answers empty history and cards.',
  }),
  Object.freeze({
    name: 'payment_method.round_trip',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.paymentMethod]),
    description: 'PaymentMethodService lists empty cards for unknown customers and refuses detaching unknown cards with not_found.',
  }),
  Object.freeze({
    name: 'dispute.validation',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.dispute]),
    description: 'DisputeService returns not_found for unknown disputes and invalid_request for missing evidence.',
  }),
  Object.freeze({
    name: 'mandate_signing.round_trip',
    domain: 'merchant' as const,
    services: Object.freeze([SERVICE_IDS.mandateSigning]),
    description: 'MandateSigningService refuses invalid kinds/claims and signs valid merchant mandates when configured.',
  }),
  Object.freeze({
    name: 'processor.session_round_trip',
    domain: 'payment_processor' as const,
    services: Object.freeze([SERVICE_IDS.processorSession]),
    description: 'ProcessorSessionService creates, reads, lists session payment methods, cancels, and returns empty read for unknown sessions.',
  }),
  Object.freeze({
    name: 'processor.cart_immutability',
    domain: 'payment_processor' as const,
    services: Object.freeze([SERVICE_IDS.processorSession]),
    description: 'ProcessorSessionService enforces write-once CreateSession, canonical cart_hash recomputation, and total/discount integrity.',
  }),
  Object.freeze({
    name: 'processor.wallet_approval_and_charge',
    domain: 'payment_processor' as const,
    services: Object.freeze([SERVICE_IDS.processorSession, SERVICE_IDS.processorBilling, SERVICE_IDS.wallet]),
    description: 'End-to-end settlement across session creation, wallet approval, metered charges, budget limit, close, and receipt update.',
  }),
  Object.freeze({
    name: 'processor.subscription_lifecycle',
    domain: 'payment_processor' as const,
    services: Object.freeze([SERVICE_IDS.processorSession, SERVICE_IDS.processorBilling, SERVICE_IDS.wallet]),
    description: 'ProcessorBillingService starts a recurring subscription on a recurring cart line, refuses non-recurring lines, and cancels.',
  }),
  Object.freeze({
    name: 'processor.budget_only_and_reauthorization',
    domain: 'payment_processor' as const,
    services: Object.freeze([SERVICE_IDS.processorSession, SERVICE_IDS.processorBilling, SERVICE_IDS.wallet]),
    description: 'Budget-only checkouts without line items, variable line item price adjustments via UpdateSessionPricing without billing, wallet reauthorization handshake, unattached capture, and close.',
  }),
  Object.freeze({
    name: 'buyer_vault.round_trip',
    domain: 'payment_processor' as const,
    services: Object.freeze([SERVICE_IDS.buyerVault]),
    description: 'BuyerVaultService vaults a tokenized card for a pairwise buyer_id, lists masked non-PCI cards, and detaches.',
  }),
  Object.freeze({
    name: 'processor_dispute.validation',
    domain: 'payment_processor' as const,
    services: Object.freeze([SERVICE_IDS.processorDispute]),
    description: 'ProcessorDisputeService validates unknown disputes/missing evidence and verifies proof_hash attribution when openDispute is supplied.',
  }),
  Object.freeze({
    name: 'wallet.decline_and_tamper',
    domain: 'wallet' as const,
    services: Object.freeze([SERVICE_IDS.processorSession, SERVICE_IDS.wallet]),
    description: 'WalletService refuses unknown checkouts, tampered cart_hash, malformed JWS, declines awaiting sessions, and locks closed sessions.',
  }),
]);

/** Static specs for the 6 packaged SDK consumer smoke checks. */
export const SMOKE_CHECK_SPECS: readonly ConformanceCheckSpec[] = Object.freeze([
  Object.freeze({
    name: 'smoke.removed_subpaths',
    domain: 'smoke' as const,
    services: Object.freeze([]),
    description: 'Legacy subpaths removed from package.json exports fail to resolve.',
  }),
  Object.freeze({
    name: 'smoke.removed_exports',
    domain: 'smoke' as const,
    services: Object.freeze([]),
    description: 'Legacy runtime symbols removed from @getonlane/mcp-payments stay absent from the root entrypoint.',
  }),
  Object.freeze({
    name: 'smoke.client_and_signer',
    domain: 'smoke' as const,
    services: Object.freeze([]),
    description: 'createLanePayments (managed, self_managed, custom SignerConfig hook), actor binders, and webhook verification work with zero network calls.',
  }),
  Object.freeze({
    name: 'smoke.catalog_and_pricing',
    domain: 'smoke' as const,
    services: Object.freeze([]),
    description: 'Catalog products, DiscountProduct/DiscountPrice, FixedPrice, RecurringPrice, VariablePrice unit rates, proof hashes, and buyer IDs validate cleanly.',
  }),
  Object.freeze({
    name: 'smoke.proto_round_trip',
    domain: 'smoke' as const,
    services: Object.freeze([]),
    description: 'Service descriptors, refusal codecs, defineProvider, and binary protobuf serialization round-trip cleanly.',
  }),
  Object.freeze({
    name: 'smoke.conformance_surface',
    domain: 'smoke' as const,
    services: Object.freeze([]),
    description: '@getonlane/mcp-payments/conformance exposes all domains, services, listConformanceChecks, runConformance, runServiceConformance, and runSmokeChecks.',
  }),
]);

/** Resolves short service names (`BuyerVaultService`) or full proto names to canonical `mcp_payments.processor.v1.*` names. */
export function resolveServiceNames(names: readonly string[]): string[] {
  const byShort = new Map(CONFORMANCE_SERVICES.map((s) => [s.name, s.typeName]));
  const byFull = new Set(CONFORMANCE_SERVICES.map((s) => s.typeName));
  const out: string[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    const resolved = byFull.has(trimmed) ? trimmed : byShort.get(trimmed);
    if (!resolved) {
      const valid = CONFORMANCE_SERVICES.map((s) => s.name).join(', ');
      throw new RangeError(`unknown service "${raw}"; expected one of: ${valid}`);
    }
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

/** Resolves a domain or service list into the canonical set of targeted service type names. */
export function resolveTargetServices(filter?: {
  services?: readonly string[];
  domain?: ConformanceDomain | 'all';
}): ReadonlySet<string> | null {
  const hasServices = filter?.services !== undefined && filter.services.length > 0;
  const hasDomain = filter?.domain !== undefined && filter.domain !== 'all';
  if (!hasServices && !hasDomain) return null;
  const set = new Set<string>();
  if (hasDomain) {
    if (!CONFORMANCE_DOMAINS.includes(filter.domain as ConformanceDomain)) {
      throw new RangeError(`unknown domain "${String(filter.domain)}"; expected one of: ${CONFORMANCE_DOMAINS.join(', ')}, all`);
    }
    for (const s of CONFORMANCE_SERVICES) {
      if (s.domain === filter.domain) set.add(s.typeName);
    }
  }
  if (hasServices) {
    for (const s of resolveServiceNames(filter.services!)) set.add(s);
  }
  return set;
}

/**
 * Lists the conformance checks in execution order, optionally filtered to a domain (`merchant`,
 * `payment_processor`, `wallet`, `all`), a list of service names, and/or the packaged SDK smoke suite (`smoke: true`).
 */
export function listConformanceChecks(filter?: {
  services?: readonly string[];
  domain?: ConformanceDomain | 'all';
  smoke?: boolean;
}): readonly ConformanceCheckSpec[] {
  const hasProtocolFilter =
    (filter?.services !== undefined && filter.services.length > 0) || filter?.domain !== undefined;
  if (filter?.smoke && !hasProtocolFilter) return SMOKE_CHECK_SPECS;
  const target = resolveTargetServices(filter);
  const protocolSpecs = !target
    ? STATIC_CHECK_SPECS
    : STATIC_CHECK_SPECS.filter((spec) => {
        if (spec.name === 'unauthenticated') return true;
        return spec.services.every((s) => target.has(s));
      });
  return filter?.smoke ? [...SMOKE_CHECK_SPECS, ...protocolSpecs] : protocolSpecs;
}

const AUTH_SCHEME_PROTO_NAME: Readonly<Record<NonNullable<ServiceConformanceOptions['authScheme']>, string>> = {
  bearer_api_key: 'AUTH_SCHEME_BEARER_API_KEY',
  api_key_header: 'AUTH_SCHEME_API_KEY_HEADER',
  basic: 'AUTH_SCHEME_BASIC',
  oauth2_client_credentials: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS',
  hmac_sha256: 'AUTH_SCHEME_HMAC_SHA256',
  mtls: 'AUTH_SCHEME_MTLS',
  none: 'AUTH_SCHEME_NONE',
};

function authDetailsFromConfig(auth: ServiceAuthConfig | undefined): Record<string, unknown> | undefined {
  if (!auth) return undefined;
  if (auth.type === 'api_key_header' && auth.headerName) return {headerName: auth.headerName};
  if (auth.type === 'oauth2_client_credentials') {
    return {tokenUrl: auth.tokenUrl, ...(auth.scopes?.length ? {scopes: [...auth.scopes]} : {})};
  }
  if (auth.type === 'hmac_sha256') {
    const out: Record<string, unknown> = {};
    if (auth.headerName) out.headerName = auth.headerName;
    if (auth.timestampHeader) out.timestampHeader = auth.timestampHeader;
    if (auth.keyIdHeader) out.keyIdHeader = auth.keyIdHeader;
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/** Infers the protobuf `AuthScheme` string and provider auth details from lightweight service conformance options. */
export function inferAuthScheme(options: ServiceConformanceOptions): {
  authScheme: string;
  auth?: Record<string, unknown>;
} {
  if (options.authScheme !== undefined) {
    const scheme = AUTH_SCHEME_PROTO_NAME[options.authScheme];
    if (!scheme) throw new RangeError(`unknown authScheme "${String(options.authScheme)}"`);
    const details = authDetailsFromConfig(options.auth);
    return {authScheme: scheme, ...(details ? {auth: details} : {})};
  }
  const auth = options.auth;
  if (!auth || auth.type === 'none') return {authScheme: 'AUTH_SCHEME_NONE'};
  const details = authDetailsFromConfig(auth);
  switch (auth.type) {
    case 'bearer_api_key':
    case 'bearer_token':
      return {authScheme: 'AUTH_SCHEME_BEARER_API_KEY'};
    case 'api_key_header':
      return {authScheme: 'AUTH_SCHEME_API_KEY_HEADER', ...(details ? {auth: details} : {})};
    case 'basic':
      return {authScheme: 'AUTH_SCHEME_BASIC'};
    case 'oauth2_client_credentials':
      return {authScheme: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS', ...(details ? {auth: details} : {})};
    case 'hmac_sha256':
      return {authScheme: 'AUTH_SCHEME_HMAC_SHA256', ...(details ? {auth: details} : {})};
    case 'mtls':
      return {authScheme: 'AUTH_SCHEME_MTLS'};
  }
}
