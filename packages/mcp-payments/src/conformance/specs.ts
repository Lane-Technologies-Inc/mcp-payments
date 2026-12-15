/**
 * @file Conformance domain/service metadata, service-definition-generated check catalogs (protocol and SDK smoke),
 * target filters, and auth scheme inference for `mcp_payments.processor.v1`.
 */

import type {LaneKeyPair} from '../lib/crypto.js';
import type {RequestHeaders} from '../transport/auth.js';
import type {ChannelOptions} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import {SERVICE_DEFINITIONS, type ServiceDomain} from '../transport/services.js';
import {
  CONFORMANCE_FIXTURES,
  compileConformanceSuite,
  type CompiledConformanceScenario,
  type CompiledConformanceSuite,
  type ConformanceFixtureSuite,
} from './fixture-suite.js';

/** The three proto domains of `mcp_payments.processor.v1`. */
export type ConformanceDomain = ServiceDomain;

/** The ordered list of protocol domains derived from `SERVICE_DEFINITIONS`. */
export const CONFORMANCE_DOMAINS: readonly ConformanceDomain[] = Object.freeze([
  ...new Set(SERVICE_DEFINITIONS.map((d) => d.domain)),
]);

/** Metadata describing one `mcp_payments.processor.v1` service targeted by conformance checks. */
export type ConformanceServiceInfo = {
  readonly name: string;
  readonly typeName: string;
  readonly domain: ConformanceDomain;
};

/** All 13 `mcp_payments.processor.v1` services derived from `SERVICE_DEFINITIONS`. */
export const CONFORMANCE_SERVICES: readonly ConformanceServiceInfo[] = Object.freeze(
  SERVICE_DEFINITIONS.map((s) =>
    Object.freeze({
      name: s.name,
      typeName: s.typeName,
      domain: s.domain,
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
 * The options of `runConformance`: the channel options (`clientId`, `clientSecret`, `headers`, and optional
 * `fetchImpl`), optional `refusedClientId` / `refusedClientSecret` / `refusedHeaders` credentials expected to fail
 * authentication, optional merchant `resource`, optional merchant `signingKeys`, optional `walletKey`, optional
 * `services` or `domain` filter to verify a subset of services, optional custom `fixtures` JSON suite, and an optional
 * `openDispute` callback for in-process dispute proof-hash attribution checks.
 */
export type ConformanceOptions = ChannelOptions & {
  refusedClientId?: string;
  refusedClientSecret?: string;
  refusedHeaders?: RequestHeaders;
  resource?: URL;
  signingKeys?: LaneKeyPair | readonly LaneKeyPair[];
  walletKey?: LaneKeyPair;
  services?: readonly string[];
  domain?: ConformanceDomain | 'all';
  fixtures?: ConformanceFixtureSuite;
  openDispute?: (checkoutId: string) => string | Promise<string>;
};

/**
 * Options for `runServiceConformance`: either a full `provider` or a lightweight endpoint target (`baseUrl` plus
 * `services` and/or `domain`), along with any `ConformanceOptions`.
 */
export type ServiceConformanceOptions = ConformanceOptions & {
  provider?: Provider;
  baseUrl?: string | URL;
  apiVersion?: string;
  apiVersionHeader?: string;
  issuer?: string;
  jwksUrl?: string;
};

const serviceIdOf = (key: (typeof SERVICE_DEFINITIONS)[number]['key']): string => {
  const found = SERVICE_DEFINITIONS.find((d) => d.key === key);
  if (!found) throw new RangeError(`SERVICE_DEFINITIONS missing key "${key}"`);
  return found.typeName;
};

/** Canonical protobuf service type names for all 13 `mcp_payments.processor.v1` services derived from `SERVICE_DEFINITIONS`. */
export const SERVICE_IDS = Object.freeze({
  cart: serviceIdOf('cart'),
  lineItem: serviceIdOf('lineItem'),
  checkout: serviceIdOf('checkout'),
  billing: serviceIdOf('billing'),
  identity: serviceIdOf('identity'),
  paymentMethod: serviceIdOf('paymentMethod'),
  dispute: serviceIdOf('dispute'),
  mandateSigning: serviceIdOf('mandateSigning'),
  processorSession: serviceIdOf('processorSession'),
  processorBilling: serviceIdOf('processorBilling'),
  buyerVault: serviceIdOf('buyerVault'),
  processorDispute: serviceIdOf('processorDispute'),
  wallet: serviceIdOf('wallet'),
});

/** Default conformance suite compiled and validated from `SERVICE_DEFINITIONS` and `src/conformance/fixtures.json`. */
export const DEFAULT_COMPILED_SUITE: CompiledConformanceSuite = compileConformanceSuite(
  SERVICE_DEFINITIONS,
  CONFORMANCE_FIXTURES,
);

const toCheckSpec = (scenario: CompiledConformanceScenario): ConformanceCheckSpec =>
  Object.freeze({
    name: scenario.name,
    domain: scenario.domain,
    services: scenario.services,
    description: scenario.description,
  });

/** Unauthenticated check spec shared across every declared service. */
export const UNAUTHENTICATED_CHECK_SPEC: ConformanceCheckSpec = Object.freeze({
  name: 'unauthenticated',
  domain: 'common' as const,
  services: Object.freeze([]),
  description: 'Calls with refused credentials fail with Connect Code.Unauthenticated.',
});

/** Specs for all protocol conformance checks generated from `SERVICE_DEFINITIONS` and `fixtures.json` in execution order. */
export const STATIC_CHECK_SPECS: readonly ConformanceCheckSpec[] = Object.freeze([
  ...DEFAULT_COMPILED_SUITE.rpcScenarios.map(toCheckSpec),
  UNAUTHENTICATED_CHECK_SPEC,
  ...DEFAULT_COMPILED_SUITE.behavioralScenarios.map(toCheckSpec),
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
    name: 'smoke.line_items_and_pricing',
    domain: 'smoke' as const,
    services: Object.freeze([]),
    description: 'Line items, DiscountLineItem/DiscountPrice, FixedPrice, RecurringPrice, VariablePrice unit rates, proof hashes, and buyer IDs validate cleanly.',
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
    description: '@getonlane/mcp-payments/conformance exposes all domains, services, JSON fixtures, generator, listConformanceChecks, runConformance, runServiceConformance, and runSmokeChecks.',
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

/** Infers the protobuf `AuthScheme` string for lightweight service conformance options without a full `Provider`. */
export function inferAuthScheme(options: ServiceConformanceOptions): {authScheme: string} {
  if (
    options.clientId !== undefined ||
    options.clientSecret !== undefined ||
    options.refusedClientId !== undefined ||
    options.refusedClientSecret !== undefined
  ) {
    return {authScheme: 'AUTH_SCHEME_BASIC'};
  }
  if (options.headers === undefined && options.refusedHeaders === undefined) {
    return {authScheme: 'AUTH_SCHEME_NONE'};
  }
  return {authScheme: 'AUTH_SCHEME_BEARER_API_KEY'};
}
