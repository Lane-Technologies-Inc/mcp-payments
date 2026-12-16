/**
 * @file Conformance domain/service metadata, the check catalogs of the processor suite, the wallet suite and the SDK
 * smoke suite, target filters, and auth scheme inference for the services at the base URL of a processor.
 */

import type {Transport} from '@connectrpc/connect';
import type {LaneIssuerKeySource, LaneKeyPair} from '../lib/crypto.js';
import type {RequestHeaders} from '../transport/auth.js';
import type {ChannelOptions} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import {SERVICE_DEFINITIONS, type ServiceDomain} from '../transport/services.js';
import type {ConformanceWebhookReceiver, ReceivedWebhook} from './webhook-receiver.js';

/** The two proto domains at the base URL of a processor: `merchant` and `payment_processor`. */
export type ConformanceDomain = ServiceDomain;

/** The ordered list of protocol domains derived from `SERVICE_DEFINITIONS`. */
export const CONFORMANCE_DOMAINS: readonly ConformanceDomain[] = Object.freeze([
  ...new Set(SERVICE_DEFINITIONS.map((d) => d.domain)),
]);

/** Metadata describing one service at the base URL of a processor that conformance checks target. */
export type ConformanceServiceInfo = {
  readonly name: string;
  readonly typeName: string;
  readonly domain: ConformanceDomain;
};

/** All 10 services derived from `SERVICE_DEFINITIONS`. */
export const CONFORMANCE_SERVICES: readonly ConformanceServiceInfo[] = Object.freeze(
  SERVICE_DEFINITIONS.map((s) =>
    Object.freeze({
      name: s.name,
      typeName: s.typeName,
      domain: s.domain,
    }),
  ),
);

/** The result of one check: `unsupported` when the target lacks a service, an option or a capability that it needs. */
export type ConformanceStatus = 'passed' | 'failed' | 'unsupported';

/** One check and its result, with the reason of a failure or skip. */
export type ConformanceCheck = {name: string; status: ConformanceStatus; detail?: string};

/**
 * Static description of one check: its name, domain, required services, contract summary, and `raw: true` for a
 * processor-tier check that calls the RPCs itself because no merchant primitive reaches that tier.
 */
export type ConformanceCheckSpec = {
  readonly name: string;
  readonly domain: ConformanceDomain | 'common' | 'smoke' | 'wallet';
  readonly services: readonly string[];
  readonly description: string;
  readonly raw?: true;
};

/** Aggregated summary returned by `runServiceConformance`, `runWalletConformance` and `runSmokeChecks`. */
export type ConformanceReport = {
  readonly ok: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly unsupported: number;
  readonly services: readonly string[];
  readonly checks: readonly ConformanceCheck[];
};

/** What pays an approval that the suite submits as the wallet: a hosted-fields token, a held authorization or a vaulted card. */
export type ConformanceInstrument = {processorToken: string} | {heldAuthorization: string} | {vaultedCard: string};

/**
 * The options of `runConformance`. The channel options (`clientId`, `clientSecret`, `headers`, `fetchImpl`) reach the
 * processor; `refusedClientId` / `refusedClientSecret` / `refusedHeaders` must fail authentication. `resource` is the
 * merchant MCP resource, and `signingKeys` makes the merchant sign its own mandates (else the processor signs). The
 * suite plays the wallet entry `wallet`, which the processor accepts, with its private key `walletKey`, and pays with
 * `instrument` (default a hosted-fields token); without both, every check that needs a wallet answers `unsupported`. `walletWebhook` is
 * the receiver that the processor posts `checkout.reauthorization_requested` to, and `openDispute` plays the card
 * network. `services` or `domain` selects a subset of the checks.
 */
export type ConformanceOptions = ChannelOptions & {
  refusedClientId?: string;
  refusedClientSecret?: string;
  refusedHeaders?: RequestHeaders;
  resource?: URL;
  signingKeys?: LaneKeyPair | readonly LaneKeyPair[];
  walletKey?: LaneKeyPair;
  wallet?: Provider;
  instrument?: ConformanceInstrument;
  walletWebhook?: ConformanceWebhookReceiver;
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
  apiVersion?: string;
  apiVersionHeader?: string;
  issuer?: string;
  jwksUrl?: string;
};

/** What a wallet under test uses to reach the processor of the suite: a Connect transport for each `checkout_url`. */
export type WalletEnvironment = {transportFor(checkoutUrl: string): Transport};

/**
 * A wallet under test. `issuer` and `keys` name how the processor of the suite verifies its payment mandates. The
 * suite plays the buyer with `approve` and `decline` on a `checkout_url`. With `webhook`, the wallet takes
 * `checkout.reauthorization_requested`: in process the suite signs it with `webhook.secret` (generated when absent) and
 * hands it to `webhook.receive`; in a live run the processor posts it to the webhook that it registered for the wallet.
 */
export type WalletUnderTest = {
  issuer: string;
  keys: LaneIssuerKeySource;
  approve(checkoutUrl: string, env: WalletEnvironment): Promise<unknown>;
  decline(checkoutUrl: string, env: WalletEnvironment): Promise<unknown>;
  webhook?: {
    secret?: string;
    receive?: (delivery: ReceivedWebhook, env: WalletEnvironment) => Promise<void>;
  };
};

/**
 * The live processor of a wallet run: a processor entry, its channel options, a merchant resource that its credential
 * owns, the wallet entry of the wallet under test when its handoff names an approval tool and, optionally, the merchant
 * signing keys. The suite builds a merchant on it with `createLanePayments` and judges the wallet from what the
 * merchant primitives answer.
 */
export type LiveWalletProcessor = ChannelOptions & {
  provider: Provider;
  resource: URL;
  wallet?: Provider;
  signingKeys?: LaneKeyPair | readonly LaneKeyPair[];
};

/**
 * Options for `runWalletConformance`. Without `live`, the suite runs its own processor in process and hands the wallet
 * a Connect transport for each `checkout_url`. With `live`, the checkouts live on that processor, and the checks that
 * only the processor can observe (`wallet.reads_picture`, `wallet.refuses_tampered_cart`) answer `unsupported`.
 */
export type WalletConformanceOptions = {
  wallet: WalletUnderTest;
  live?: LiveWalletProcessor;
};

const serviceIdOf = (key: (typeof SERVICE_DEFINITIONS)[number]['key']): string => {
  const found = SERVICE_DEFINITIONS.find((d) => d.key === key);
  if (!found) throw new RangeError(`SERVICE_DEFINITIONS missing key "${key}"`);
  return found.typeName;
};

/** Canonical protobuf service type names for all 10 services derived from `SERVICE_DEFINITIONS`. */
export const SERVICE_IDS = Object.freeze({
  quote: serviceIdOf('quote'),
  lineItem: serviceIdOf('lineItem'),
  checkout: serviceIdOf('checkout'),
  billing: serviceIdOf('billing'),
  identity: serviceIdOf('identity'),
  dispute: serviceIdOf('dispute'),
  mandateSigning: serviceIdOf('mandateSigning'),
  processorCheckout: serviceIdOf('processorCheckout'),
  processorBilling: serviceIdOf('processorBilling'),
  processorDispute: serviceIdOf('processorDispute'),
});

const spec = (s: ConformanceCheckSpec): ConformanceCheckSpec => Object.freeze({...s, services: Object.freeze([...s.services])});
const PAID = [SERVICE_IDS.quote, SERVICE_IDS.checkout, SERVICE_IDS.billing];
const rpcs = (key: 'processorCheckout' | 'processorBilling' | 'processorDispute', name: string): ConformanceCheckSpec =>
  spec({
    name: `rpcs.processor.${name}`,
    domain: 'payment_processor',
    services: [SERVICE_IDS[key]],
    description: `Every RPC of the processor ${name} answers a protobuf response with a defined outcome (answer or refusal).`,
    raw: true,
  });

/** Unauthenticated check spec shared across every declared service. */
export const UNAUTHENTICATED_CHECK_SPEC: ConformanceCheckSpec = spec({
  name: 'unauthenticated',
  domain: 'common',
  services: [],
  description: 'A merchant built with a refused credential is refused with unauthenticated (Connect Code.Unauthenticated).',
});

/** The checks of the processor suite in execution order. */
export const STATIC_CHECK_SPECS: readonly ConformanceCheckSpec[] = Object.freeze([
  UNAUTHENTICATED_CHECK_SPEC,
  rpcs('processorCheckout', 'CheckoutService'),
  rpcs('processorBilling', 'BillingService'),
  rpcs('processorDispute', 'DisputeService'),
  spec({
    name: 'processor.session_round_trip',
    domain: 'payment_processor',
    services: [SERVICE_IDS.processorCheckout],
    description: 'The processor CheckoutService creates, reads, cancels, and returns an empty read for unknown checkouts.',
    raw: true,
  }),
  spec({
    name: 'processor.cart_immutability',
    domain: 'payment_processor',
    services: [SERVICE_IDS.processorCheckout],
    description: 'The processor CheckoutService enforces write-once CreateCheckout, canonical cart_hash recomputation, and total/discount integrity.',
    raw: true,
  }),
  spec({
    name: 'line_items.round_trip',
    domain: 'merchant',
    services: [SERVICE_IDS.lineItem],
    description: 'lane.lineItems creates, reads, updates, lists, syncs and archives a line item.',
  }),
  spec({
    name: 'quote.round_trip',
    domain: 'merchant',
    services: [SERVICE_IDS.quote],
    description: 'quote(id) adds, merges, reads, removes and clears lines, and refuses a conflicting price with quote_line_items_conflict.',
  }),
  spec({
    name: 'identity.round_trip',
    domain: 'merchant',
    services: [SERVICE_IDS.identity],
    description: 'lane.identities lists identities and answers null for an unknown buyer.',
  }),
  spec({
    name: 'paid_tool.fixed',
    domain: 'merchant',
    services: PAID,
    description:
      'A fixed lane.paidTool answers payment_required with a checkout_url; after the suite approves over wallet.v1 the call runs, charges the price and closes with its proof hash, and updateReceipt attests delivery.',
  }),
  spec({
    name: 'quote.multi_tool',
    domain: 'merchant',
    services: PAID,
    description:
      'Two lane.tool handlers fill one quote(id); freeze and checkout answer the handoff, the suite approves, the paid checkout charges both lines, closes and reverses, and a second quote cancels before approval.',
  }),
  spec({
    name: 'paid_tool.variable_shared_cart',
    domain: 'merchant',
    services: PAID,
    description:
      'Two variable lane.paidTool share one cart: one approval, calls across both tools, a top-up approved over wallet.v1 on the same checkout id, and lane.release.',
  }),
  spec({
    name: 'wallet_service.decline',
    domain: 'merchant',
    services: [SERVICE_IDS.quote, SERVICE_IDS.checkout],
    description: 'Decline at the checkout_url answers a signed rejection receipt for the checkout, and the URL then answers NotFound.',
  }),
  spec({
    name: 'wallet_service.forged_url',
    domain: 'merchant',
    services: [SERVICE_IDS.quote, SERVICE_IDS.checkout],
    description: 'A checkout_url with a tampered capability answers NotFound on every wallet.v1 RPC.',
  }),
  spec({
    name: 'wallet_service.wallet_not_accepted',
    domain: 'merchant',
    services: [SERVICE_IDS.quote, SERVICE_IDS.checkout],
    description: 'SubmitApproval with a mandate from an issuer outside accepted_wallets answers wallet_not_accepted.',
  }),
  spec({
    name: 'wallet_service.supported_payment_methods',
    domain: 'merchant',
    services: PAID,
    description:
      'A merchant that supports only the wallet of the suite freezes a cart that accepts only that wallet and a handoff that offers only it; SubmitApproval from an external wallet and from the hosted card checkout answers wallet_not_accepted, the supported wallet approves, and a merchant that adds the hosted card checkout freezes a cart that accepts it.',
  }),
  spec({
    name: 'wallet_service.revoke',
    domain: 'merchant',
    services: PAID,
    description: 'Revoke ends an approved budget: the merchant can charge before it and cannot charge after it.',
  }),
  spec({
    name: 'wallet_service.reauthorization_webhook',
    domain: 'merchant',
    services: PAID,
    description: 'A top-up posts a signed Standard Webhooks checkout.reauthorization_requested event with the checkout_url to the webhook of the issuing wallet.',
  }),
  spec({
    name: 'subscription.lifecycle',
    domain: 'merchant',
    services: PAID,
    description: 'A recurring line starts a subscription on an approved checkout, and cancelSubscription stops it.',
  }),
  spec({
    name: 'dispute.attribution',
    domain: 'merchant',
    services: [...PAID, SERVICE_IDS.dispute],
    description: 'lane.disputes judges evidence against the proof hash of the close: the delivered output verifies, other output mismatches, and an unknown dispute is not_found.',
  }),
]);

/** The checks of the wallet suite in execution order. */
export const WALLET_CHECK_SPECS: readonly ConformanceCheckSpec[] = Object.freeze([
  spec({name: 'wallet.reads_picture', domain: 'wallet', services: [], description: 'The wallet reads GetCheckout at the checkout_url before it approves.'}),
  spec({
    name: 'wallet.mandate_verifies',
    domain: 'wallet',
    services: [],
    description: 'The payment mandate verifies with the key of the wallet and names its iss, the processor as aud, the checkout, the cart_hash, the merchant and a budget that covers the cart.',
  }),
  spec({name: 'wallet.declines', domain: 'wallet', services: [], description: 'A buyer who declines makes the wallet call Decline at the checkout_url and submit no mandate.'}),
  spec({name: 'wallet.refuses_tampered_cart', domain: 'wallet', services: [], description: 'The wallet submits no mandate for a checkout whose cart does not hash to its cart_hash.'}),
  spec({
    name: 'wallet.answers_reauthorization',
    domain: 'wallet',
    services: [],
    description: 'The wallet answers a signed checkout.reauthorization_requested webhook by approving the top-up with a new mandate through SubmitApproval.',
  }),
]);

/** Static specs for the 6 packaged SDK consumer smoke checks. */
export const SMOKE_CHECK_SPECS: readonly ConformanceCheckSpec[] = Object.freeze([
  spec({name: 'smoke.removed_subpaths', domain: 'smoke', services: [], description: 'Legacy subpaths removed from package.json exports fail to resolve.'}),
  spec({
    name: 'smoke.removed_exports',
    domain: 'smoke',
    services: [],
    description: 'Legacy runtime symbols removed from @getonlane/mcp-payments stay absent from the root entrypoint.',
  }),
  spec({
    name: 'smoke.client_and_signer',
    domain: 'smoke',
    services: [],
    description: 'createLanePayments (managed, self_managed, custom SignerConfig hook), actor binders, and webhook verification work with zero network calls.',
  }),
  spec({
    name: 'smoke.line_items_and_pricing',
    domain: 'smoke',
    services: [],
    description: 'Line items, DiscountLineItem/DiscountPrice, FixedPrice, RecurringPrice, VariablePrice unit rates, proof hashes, and buyer IDs validate cleanly.',
  }),
  spec({
    name: 'smoke.proto_round_trip',
    domain: 'smoke',
    services: [],
    description: 'Service descriptors, refusal codecs, defineProvider, and binary protobuf serialization round-trip cleanly.',
  }),
  spec({
    name: 'smoke.conformance_surface',
    domain: 'smoke',
    services: [],
    description:
      '@getonlane/mcp-payments/providers/conformance exposes the domains, services, check lists, runConformance, runServiceConformance, runWalletConformance, conformanceWebhookReceiver and runSmokeChecks.',
  }),
]);

/** Resolves short service names (`DisputeService`, the merchant service for a name both tiers use) or full proto names to canonical names. */
export function resolveServiceNames(names: readonly string[]): string[] {
  const byShort = new Map([...CONFORMANCE_SERVICES].reverse().map((s) => [s.name, s.typeName]));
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
 * Lists the processor checks in execution order, optionally filtered to a domain (`merchant`, `payment_processor`,
 * `all`) or a list of service names, and preceded by the packaged SDK smoke suite with `smoke: true`.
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
    : STATIC_CHECK_SPECS.filter((s) => s.name === 'unauthenticated' || s.services.every((svc) => target.has(svc)));
  return filter?.smoke ? [...SMOKE_CHECK_SPECS, ...protocolSpecs] : protocolSpecs;
}

/** Lists the checks of the wallet suite in execution order. */
export function listWalletConformanceChecks(): readonly ConformanceCheckSpec[] {
  return WALLET_CHECK_SPECS;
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
