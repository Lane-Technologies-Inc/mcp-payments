/**
 * @file Public `@getonlane/mcp-payments/conformance` entry point executing service-definition-generated RPC liveness
 * checks, the `unauthenticated` check, chained JSON conformance fixtures (`src/conformance/fixtures.json`), and the
 * packaged SDK smoke suite (`runSmokeChecks`).
 */

import {API_VERSION, MERCHANT_SIGNING_JWKS_PATH} from './definitions.js';
import {assertLaneUrl} from './lib/common.js';
import type {LaneKeyPair} from './lib/crypto.js';
import {keySigner} from './signer/signers.js';
import {channelFor, processorClients} from './transport/connect.js';
import {defineProvider, type Provider} from './transport/providers.js';
import {SERVICE_DEFINITIONS} from './transport/services.js';
import {
  CONFORMANCE_FIXTURES,
  compileConformanceSuite,
  generateConformanceFixtures,
  type ConformanceArtifactSpec,
  type ConformanceExpectation,
  type ConformanceFixtureSuite,
  type ConformanceScenarioFixture,
  type ConformanceStepFixture,
} from './conformance/fixture-suite.js';
import {runFixtureScenario} from './conformance/fixture-runner.js';
import {summarizeChecks, type ConformanceContext, type Plainly} from './conformance/harness.js';
import {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_SERVICES,
  DEFAULT_COMPILED_SUITE,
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
import {runUnauthenticatedCheck} from './conformance/universal.js';

export {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_FIXTURES,
  CONFORMANCE_SERVICES,
  generateConformanceFixtures,
  listConformanceChecks,
  runSmokeChecks,
  type ConformanceArtifactSpec,
  type ConformanceCheck,
  type ConformanceCheckSpec,
  type ConformanceDomain,
  type ConformanceExpectation,
  type ConformanceFixtureSuite,
  type ConformanceOptions,
  type ConformanceReport,
  type ConformanceScenarioFixture,
  type ConformanceServiceInfo,
  type ConformanceStatus,
  type ConformanceStepFixture,
  type ServiceConformanceOptions,
};

/**
 * Runs the conformance checks generated from `SERVICE_DEFINITIONS` and `fixtures.json` (or `options.fixtures`)
 * against a provider and answers one result per check, in a fixed order.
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
  const compiled =
    options.fixtures !== undefined
      ? compileConformanceSuite(SERVICE_DEFINITIONS, options.fixtures)
      : DEFAULT_COMPILED_SUITE;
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

  const results: ConformanceCheck[] = [];
  for (const rpcScenario of compiled.rpcScenarios) {
    if (!ctx.shouldInclude(rpcScenario.services)) continue;
    results.push(await runFixtureScenario(rpcScenario, compiled.defaults, ctx));
  }
  results.push(await runUnauthenticatedCheck(ctx));
  for (const scenario of compiled.behavioralScenarios) {
    if (!ctx.shouldInclude(scenario.services)) continue;
    results.push(await runFixtureScenario(scenario, compiled.defaults, ctx));
  }
  return results;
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
