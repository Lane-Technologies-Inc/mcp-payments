/**
 * @file Public `@getonlane/mcp-payments/conformance` entry point composing the split service conformance modules
 * (`universal`, `merchant-catalog-cart`, `merchant-operations`, `processor-session`, `processor-billing`,
 * `processor-vault-dispute`, `wallet`) and the packaged SDK smoke suite (`runSmokeChecks`).
 */

import {API_VERSION, MERCHANT_SIGNING_JWKS_PATH} from './definitions.js';
import {assertLaneUrl} from './lib/common.js';
import type {LaneKeyPair} from './lib/crypto.js';
import {keySigner} from './signer/signers.js';
import {channelFor, processorClients} from './transport/connect.js';
import {defineProvider, type Provider} from './transport/providers.js';
import {summarizeChecks, type ConformanceContext, type Plainly} from './conformance/harness.js';
import {runMerchantCatalogCartChecks} from './conformance/merchant-catalog-cart.js';
import {runMerchantOperationChecks} from './conformance/merchant-operations.js';
import {runProcessorBillingChecks} from './conformance/processor-billing.js';
import {runProcessorSessionChecks} from './conformance/processor-session.js';
import {runProcessorVaultDisputeChecks} from './conformance/processor-vault-dispute.js';
import {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_SERVICES,
  inferAuthScheme,
  listConformanceChecks,
  resolveTargetServices,
  type ConformanceCheck,
  type ConformanceCheckSpec,
  type ConformanceDomain,
  type ConformanceOptions,
  type ConformanceReport,
  type ConformanceServiceInfo,
  type ConformanceStatus,
  type ServiceConformanceOptions,
} from './conformance/specs.js';
import {runSmokeChecks} from './conformance/smoke.js';
import {runUniversalChecks} from './conformance/universal.js';
import {runWalletChecks} from './conformance/wallet.js';

export {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_SERVICES,
  listConformanceChecks,
  runSmokeChecks,
  type ConformanceCheck,
  type ConformanceCheckSpec,
  type ConformanceDomain,
  type ConformanceOptions,
  type ConformanceReport,
  type ConformanceServiceInfo,
  type ConformanceStatus,
  type ServiceConformanceOptions,
};

/**
 * Runs the conformance checks against a provider and answers one result per check, in a fixed order.
 *
 * When `options.services` or `options.domain` is set, only the checks matching the selected services (plus
 * `unauthenticated`) run. Otherwise every check across all 13 `mcp_payments.processor.v1` services runs, reporting
 * `unsupported` for checks whose required services are not declared in `provider.processor.services`.
 */
export async function runConformance(provider: Provider, options: ConformanceOptions = {}): Promise<ConformanceCheck[]> {
  const resource = options.resource !== undefined ? assertLaneUrl('resource', options.resource) : undefined;
  const target = resolveTargetServices({
    ...(options.services !== undefined ? {services: options.services} : {}),
    ...(options.domain !== undefined ? {domain: options.domain} : {}),
  });
  const signer =
    options.signingKeys !== undefined
      ? keySigner(options.signingKeys, new URL(MERCHANT_SIGNING_JWKS_PATH, resource ?? 'https://conformance.example'))
      : undefined;
  const transport = channelFor(provider, options);
  const declared = new Set(provider.processor?.services ?? []);
  const activeDeclared = target ? new Set([...declared].filter((s) => target.has(s))) : declared;
  const firstSigningKey = Array.isArray(options.signingKeys) ? options.signingKeys[0] : (options.signingKeys as LaneKeyPair | undefined);

  const ctx: ConformanceContext = {
    provider,
    options,
    resource,
    merchantResource: resource ?? new URL('https://conformance-merchant.example/mcp'),
    processorIssuer: provider.keys!.issuer,
    firstSigningKey,
    signer,
    transport,
    activeDeclared,
    run: crypto.randomUUID().slice(0, 8),
    raw: processorClients(transport) as unknown as Record<string, Plainly>,
    rpc: processorClients(transport),
    shouldInclude: (needs) => (!target ? true : needs.every((s) => target.has(s))),
  };

  return [
    ...(await runUniversalChecks(ctx)),
    ...(await runMerchantCatalogCartChecks(ctx)),
    ...(await runMerchantOperationChecks(ctx)),
    ...(await runProcessorSessionChecks(ctx)),
    ...(await runProcessorBillingChecks(ctx)),
    ...(await runProcessorVaultDisputeChecks(ctx)),
    ...(await runWalletChecks(ctx)),
  ];
}

/**
 * Verifies one or more `mcp_payments.processor.v1` services (or an entire domain) against a running or in-process
 * implementation, returning an aggregated `ConformanceReport`.
 *
 * Callers can pass a full `provider` or simply `{baseUrl, services}` (or `{baseUrl, domain}`) without authoring a
 * `provider.json`.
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
    const {authScheme, auth: authDetails} = inferAuthScheme(options);
    provider = defineProvider({
      id: 'conformance-target',
      displayName: 'Conformance Target',
      role: 'ROLE_PROCESSOR',
      baseUrl,
      protocol: 'PROTOCOL_CONNECT',
      authScheme,
      ...(authDetails ? {auth: authDetails} : {}),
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
