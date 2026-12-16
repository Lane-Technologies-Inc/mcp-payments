/**
 * @file The `@getonlane/mcp-payments/providers/conformance` entry point: the suites that test a processor, a wallet and
 * the packaged SDK.
 */

import {API_VERSION} from './definitions.js';
import {assertLaneUrl} from './lib/common.js';
import {channelFor, processorClients} from './transport/connect.js';
import {defineProvider, type Provider} from './transport/providers.js';
import {runCheck, summarizeChecks, type ConformanceContext, type Plainly} from './conformance/harness.js';
import * as merchant from './conformance/merchant.js';
import {cartImmutability, rpcsCheck, sessionRoundTrip} from './conformance/processor-tier.js';
import {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_SERVICES,
  STATIC_CHECK_SPECS,
  inferAuthScheme,
  listConformanceChecks,
  listWalletConformanceChecks,
  resolveTargetServices,
  type ConformanceCheck,
  type ConformanceCheckSpec,
  type ConformanceDomain,
  type ConformanceInstrument,
  type ConformanceOptions,
  type ConformanceReport,
  type ConformanceServiceInfo,
  type ConformanceStatus,
  type LiveWalletProcessor,
  type ServiceConformanceOptions,
  type WalletConformanceOptions,
  type WalletEnvironment,
  type WalletUnderTest,
} from './conformance/specs.js';
import {runSmokeChecks} from './conformance/smoke.js';
import {runUnauthenticatedCheck} from './conformance/universal.js';
import {runWalletConformance} from './conformance/wallet-suite.js';
import {conformanceWebhookReceiver, type ConformanceWebhookReceiver, type ReceivedWebhook} from './conformance/webhook-receiver.js';

export {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_SERVICES,
  conformanceWebhookReceiver,
  listConformanceChecks,
  listWalletConformanceChecks,
  runSmokeChecks,
  runWalletConformance,
  type ConformanceCheck,
  type ConformanceCheckSpec,
  type ConformanceDomain,
  type ConformanceInstrument,
  type ConformanceOptions,
  type ConformanceReport,
  type ConformanceServiceInfo,
  type ConformanceStatus,
  type ConformanceWebhookReceiver,
  type LiveWalletProcessor,
  type ReceivedWebhook,
  type ServiceConformanceOptions,
  type WalletConformanceOptions,
  type WalletEnvironment,
  type WalletUnderTest,
};

const RUNNERS: Readonly<Record<string, (ctx: ConformanceContext) => Promise<void>>> = {
  'rpcs.processor.CheckoutService': (ctx) => rpcsCheck(ctx, 'processorCheckout'),
  'rpcs.processor.BillingService': (ctx) => rpcsCheck(ctx, 'processorBilling'),
  'rpcs.processor.DisputeService': (ctx) => rpcsCheck(ctx, 'processorDispute'),
  'processor.session_round_trip': sessionRoundTrip,
  'processor.cart_immutability': cartImmutability,
  'line_items.round_trip': merchant.lineItemsRoundTrip,
  'quote.round_trip': merchant.quoteRoundTrip,
  'identity.round_trip': merchant.identityRoundTrip,
  'paid_tool.fixed': merchant.paidToolFixed,
  'quote.multi_tool': merchant.quoteMultiTool,
  'paid_tool.variable_shared_cart': merchant.paidToolVariableSharedCart,
  'wallet_service.decline': merchant.walletDecline,
  'wallet_service.forged_url': merchant.walletForgedUrl,
  'wallet_service.wallet_not_accepted': merchant.walletNotAccepted,
  'wallet_service.supported_payment_methods': merchant.walletSupportedPaymentMethods,
  'wallet_service.revoke': merchant.walletRevoke,
  'wallet_service.reauthorization_webhook': merchant.walletReauthorizationWebhook,
  'subscription.lifecycle': merchant.subscriptionLifecycle,
  'dispute.attribution': merchant.disputeAttribution,
};

/**
 * Runs the processor suite against `provider` and answers one result per check of `listConformanceChecks`, in that
 * order. The checks drive a merchant that `createLanePayments` builds on `provider`, except the checks of the
 * processor-tier services, which no merchant primitive reaches. A check answers `unsupported` when `processor.services`
 * lacks a service that it needs, or `options` lacks an option that it needs. With `options.services` or
 * `options.domain`, only the matching checks and `unauthenticated` run.
 */
export async function runConformance(provider: Provider, options: ConformanceOptions = {}): Promise<ConformanceCheck[]> {
  const resource = options.resource !== undefined ? assertLaneUrl('resource', options.resource) : new URL('https://conformance-merchant.example/mcp');
  const target = resolveTargetServices({
    ...(options.services !== undefined ? {services: options.services} : {}),
    ...(options.domain !== undefined ? {domain: options.domain} : {}),
  });
  const transport = channelFor(provider, options);
  const declared = new Set(provider.processor?.services ?? []);
  const ctx: ConformanceContext = {
    provider,
    options,
    resource,
    processorIssuer: provider.keys!.issuer,
    transport,
    activeDeclared: target ? new Set([...declared].filter((s) => target.has(s))) : declared,
    run: crypto.randomUUID().slice(0, 8),
    raw: processorClients(transport) as unknown as Record<string, Plainly>,
    rpc: processorClients(transport),
  };
  const results: ConformanceCheck[] = [];
  for (const spec of STATIC_CHECK_SPECS) {
    if (spec.name === 'unauthenticated') {
      results.push(await runUnauthenticatedCheck(ctx));
      continue;
    }
    if (target && !spec.services.every((s) => target.has(s))) continue;
    results.push(await runCheck(spec.name, spec.services, ctx.activeDeclared, () => RUNNERS[spec.name]!(ctx)));
  }
  return results;
}

/**
 * Runs the processor suite against the services at the base URL of a processor, and answers a `ConformanceReport`. Pass
 * a full `provider`, or only a `baseUrl`, which needs no `provider.json`. `services` or `domain` selects the services
 * to check, by default all.
 */
export async function runServiceConformance(options: ServiceConformanceOptions): Promise<ConformanceReport> {
  const target = resolveTargetServices({
    ...(options.services !== undefined ? {services: options.services} : {}),
    ...(options.domain !== undefined ? {domain: options.domain} : {}),
  });
  let provider: Provider;
  if (options.provider) {
    provider = options.provider;
  } else {
    if (options.baseUrl === undefined) {
      throw new TypeError('runServiceConformance requires either provider or baseUrl');
    }
    const rawUrl = typeof options.baseUrl === 'string' ? URL.parse(options.baseUrl) : options.baseUrl;
    if (!rawUrl) throw new TypeError('baseUrl must be a valid URL');
    let baseUrl = assertLaneUrl('baseUrl', rawUrl).href;
    while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
    const selectedServices = target ? [...target] : CONFORMANCE_SERVICES.map((s) => s.typeName);
    const {authScheme} = inferAuthScheme(options);
    provider = defineProvider({
      id: 'conformance-target',
      displayName: 'Conformance Target',
      role: 'ROLE_PROCESSOR',
      baseUrl,
      protocol: 'PROTOCOL_CONNECT',
      authScheme,
      apiVersion: options.apiVersion ?? API_VERSION,
      apiVersionHeader: options.apiVersionHeader ?? 'mcp-payments-version',
      keys: {
        issuer: options.issuer ?? `${baseUrl}/client`,
        jwksUrl: options.jwksUrl ?? `${baseUrl}/keys.json`,
      },
      processor: {services: selectedServices},
    });
  }
  const declared = provider.processor?.services ?? [];
  const activeServices = target ? declared.filter((s) => target.has(s)) : [...declared];
  const checks = await runConformance(provider, options);
  return summarizeChecks(checks, activeServices);
}
