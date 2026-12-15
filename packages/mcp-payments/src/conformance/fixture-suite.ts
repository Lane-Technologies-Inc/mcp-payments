/**
 * @file Service-definition-driven conformance generator and JSON fixture validator (`SERVICE_DEFINITIONS` +
 * `src/conformance/fixtures.json`). Compiles universal RPC liveness fixtures directly from Connect `DescService`
 * descriptors and validates every chained scenario step's request JSON and expected outcome names against each RPC's
 * protobuf `DescMethod` input/output descriptors.
 */

import {fromJson, type DescMethod, type JsonValue as ProtoJsonValue} from '@bufbuild/protobuf';
import {refusalCodeCodec, type PeriodFrequency} from '../lib/proto.js';
import {SERVICE_DEFINITIONS, type ServiceDefinition, type ServiceDomain} from '../transport/services.js';
import rawFixtures from './fixtures.json' with {type: 'json'};

/** JSON price definition for a synthetic line item inside a conformance `cart_mandate` artifact. */
export type ConformanceLineItemPriceSpec =
  | {readonly type: 'fixed'; readonly amountCents: number}
  | {
      readonly type: 'variable';
      readonly billingTerms: string;
      readonly quoteCents?: number;
      readonly rate?: {readonly unit: string; readonly unitPriceCents: number; readonly perUnits?: number};
      readonly estimatedUnits?: string;
    }
  | {readonly type: 'recurring'; readonly amountCents: number; readonly frequency: PeriodFrequency; readonly quoteCents?: number}
  | {readonly type: 'discount'; readonly amountCents: number};

/** JSON line item definition for a synthetic conformance `cart_mandate` artifact. */
export type ConformanceLineItemSpec = {
  readonly id: string;
  readonly version?: number;
  readonly title: string;
  readonly quantity?: number;
  readonly appliesToId?: string;
  readonly price: ConformanceLineItemPriceSpec;
};

/** Declarative artifact prepared before executing a conformance fixture step. */
export type ConformanceArtifactSpec =
  | {
      readonly as: string;
      readonly type: 'line_item_hash';
      readonly lineItem: {
        readonly id: string;
        readonly title: string;
        readonly version?: number;
        readonly description?: string;
        readonly appliesToLineItemId?: string;
      };
    }
  | {
      readonly as: string;
      readonly type: 'proof_hash';
      readonly value: unknown;
    }
  | {
      readonly as: string;
      readonly type: 'cart_mandate';
      readonly checkoutId: string;
      readonly quoteCents?: number;
      readonly maximumTotalCents?: number;
      readonly predictedBudgetCents?: number;
      readonly description?: string;
      readonly cartHashOverride?: string;
      readonly lineItems?: readonly ConformanceLineItemSpec[];
    }
  | {
      readonly as: string;
      readonly type: 'open_payment_mandate';
      readonly checkoutId: string;
      readonly cartHash: string;
      readonly mandateJti: string;
      readonly budgetCents: number;
    }
  | {
      readonly as: string;
      readonly type: 'charge_receipt';
      readonly jti: string;
      readonly checkoutId: string;
      readonly paymentMandateId: string;
      readonly idempotencyKey: string;
      readonly lineItemId?: string;
      readonly amountCents: number;
      readonly usage?: {readonly quantity: string; readonly unit: string};
      readonly discountCents?: number;
      readonly reason?: string;
    }
  | {
      readonly as: string;
      readonly type: 'order_confirmation';
      readonly jti: string;
      readonly orderId: string;
      readonly checkoutId: string;
      readonly cartHash: string;
      readonly paymentMandateId: string;
      readonly proofHash?: string;
      readonly rollup?: {readonly cartArtifact?: string; readonly receiptArtifacts: readonly string[]};
      readonly overrideTotals?: {
        readonly finalTotalCents: number;
        readonly lineTotals: ReadonlyArray<{
          readonly lineItemId?: string;
          readonly grossCents: number;
          readonly discountCents: number;
          readonly amountCents: number;
          readonly chargeCount: number;
          readonly chargeReceiptIds: readonly string[];
        }>;
      };
    }
  | {
      readonly as: string;
      readonly type: 'delivery_attestation';
      readonly jti: string;
      readonly orderId: string;
      readonly checkoutId: string;
      readonly cartHash: string;
      readonly proofHash: string;
    }
  | {
      readonly as: string;
      readonly type: 'open_dispute';
      readonly checkoutId: string;
    };

/** Declarative expected-output assertions checked against one RPC response's protobuf JSON form. */
export type ConformanceExpectation = {
  readonly outcome?: string;
  readonly anyOutcome?: boolean;
  readonly anyOf?: readonly ConformanceExpectation[];
  readonly equals?: Readonly<Record<string, unknown>>;
  readonly equalsIfPresent?: Readonly<Record<string, unknown>>;
  readonly exists?: readonly string[];
  readonly absent?: readonly string[];
  readonly length?: Readonly<Record<string, number>>;
  readonly minLength?: Readonly<Record<string, number>>;
  readonly minSum?: {readonly paths: readonly string[]; readonly min: number};
  readonly contains?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly notContains?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly jwtParts?: readonly string[];
  readonly cartPredictedBudgetCents?: number;
  readonly settlementReceiptIfPresent?: {readonly path: string; readonly status: string; readonly amountCents: number};
  readonly failDetail?: string;
};

/** Optional execution precondition evaluated before running a fixture step. */
export type ConformanceStepCondition = 'hasResource' | 'hasOpenDispute';

/** One RPC call inside a chained conformance fixture scenario. */
export type ConformanceStepFixture = {
  readonly id?: string;
  readonly when?: ConformanceStepCondition;
  readonly service: string;
  readonly method: string;
  readonly path?: string;
  readonly prepare?: readonly ConformanceArtifactSpec[];
  readonly attachResource?: boolean;
  readonly signRequired?: boolean;
  readonly onUnimplemented?: 'unsupported';
  readonly onUnimplementedDetail?: string;
  readonly request: Readonly<Record<string, unknown>>;
  readonly expect: ConformanceExpectation;
};

/** One declarative chained conformance scenario with inputs, step bindings, and expected outputs. */
export type ConformanceScenarioFixture = {
  readonly name: string;
  readonly description: string;
  readonly domain?: ServiceDomain;
  readonly services?: readonly string[];
  readonly generatedFrom?: string;
  readonly vars?: Readonly<Record<string, unknown>>;
  readonly steps: readonly ConformanceStepFixture[];
};

/** Default template variables shared across a conformance fixture suite. */
export type ConformanceFixtureDefaults = {
  readonly caller: {readonly sub: string; readonly clientResource: string};
  readonly argsHash: string;
  readonly currency: string;
};

/** Complete JSON conformance fixture suite containing defaults and chained scenarios. */
export type ConformanceFixtureSuite = {
  readonly schemaVersion: string;
  readonly defaults: ConformanceFixtureDefaults;
  readonly scenarios: readonly ConformanceScenarioFixture[];
};

/** A fixture step resolved against its `ServiceDefinition` and Connect `DescMethod`. */
export type CompiledConformanceStep = {
  readonly fixture: ConformanceStepFixture;
  readonly definition: ServiceDefinition;
  readonly method: DescMethod;
};

/** A conformance scenario compiled and validated against `SERVICE_DEFINITIONS`. */
export type CompiledConformanceScenario = {
  readonly name: string;
  readonly description: string;
  readonly domain: ServiceDomain;
  readonly services: readonly string[];
  readonly generatedFrom?: string;
  readonly vars: Readonly<Record<string, unknown>>;
  readonly steps: readonly CompiledConformanceStep[];
};

/** Compiled check catalog generated from `SERVICE_DEFINITIONS` and a `ConformanceFixtureSuite`. */
export type CompiledConformanceSuite = {
  readonly defaults: ConformanceFixtureDefaults;
  readonly rpcScenarios: readonly CompiledConformanceScenario[];
  readonly behavioralScenarios: readonly CompiledConformanceScenario[];
};

const EXACT_PLACEHOLDER = /^\{\{([^{}]+)\}\}$/;
const INLINE_PLACEHOLDER = /\{\{([^{}]+)\}\}/g;
const REFUSAL_CODES: ReadonlySet<string> = new Set(refusalCodeCodec.values);

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/** The single declarative JSON conformance fixture file shipped with `@getonlane/mcp-payments`. */
export const CONFORMANCE_FIXTURES: ConformanceFixtureSuite = deepFreeze(rawFixtures as ConformanceFixtureSuite);

/** Resolves a dotted path (`"a.b.0.c"`) inside a nested object/array value. */
export function getPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/** Resolves `{{...}}` placeholders inside a JSON tree against `scope` with an optional fallback for validation. */
export function resolveTemplates(
  value: unknown,
  scope: Readonly<Record<string, unknown>>,
  fallback?: (expr: string) => unknown,
): unknown {
  if (typeof value === 'string') {
    const exact = EXACT_PLACEHOLDER.exec(value);
    if (exact) {
      const expr = exact[1]!.trim();
      const found = getPath(scope, expr);
      if (found !== undefined) return found;
      if (fallback) return fallback(expr);
      throw new RangeError(`unresolved conformance fixture template "${value}"`);
    }
    if (!value.includes('{{')) return value;
    return value.replace(INLINE_PLACEHOLDER, (_match, rawExpr: string) => {
      const expr = rawExpr.trim();
      const found = getPath(scope, expr);
      if (found !== undefined) return String(found);
      if (fallback) return String(fallback(expr));
      throw new RangeError(`unresolved conformance fixture template "{{${expr}}}"`);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplates(item, scope, fallback));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveTemplates(v, scope, fallback);
    }
    return out;
  }
  return value;
}

/**
 * Generates the universal `rpcs.<ServiceName>` conformance scenarios directly from `SERVICE_DEFINITIONS`, inspecting
 * every Connect `DescMethod` input descriptor to supply minimal `caller` / `actor` fields.
 */
export function buildServiceRpcFixtures(
  definitions: readonly ServiceDefinition[] = SERVICE_DEFINITIONS,
): readonly ConformanceScenarioFixture[] {
  return Object.freeze(
    definitions.map((def) =>
      deepFreeze({
        name: `rpcs.${def.name}`,
        domain: def.domain,
        services: [def.typeName],
        generatedFrom: def.protoFile,
        description: `Every RPC of ${def.name} answers a protobuf response with a defined outcome (answer or refusal).`,
        steps: def.service.methods.map((m) => {
          const fields = new Set(m.input.fields.map((f) => f.localName));
          const request: Record<string, unknown> = {
            ...(fields.has('caller') ? {caller: '{{defaults.caller}}'} : {}),
            ...(fields.has('actor') ? {actor: {caller: '{{defaults.caller}}'}} : {}),
          };
          return {
            service: def.name,
            method: m.name,
            path: `/${def.typeName}/${m.name}`,
            request,
            expect: {
              anyOutcome: true,
              failDetail: `${m.name} answered no outcome`,
            },
          };
        }),
      }),
    ),
  );
}

function validateExpectationOutcome(
  expectation: ConformanceExpectation,
  method: DescMethod,
  label: string,
): void {
  const outcomeOneof = method.output.oneofs.find((o) => o.name === 'outcome');
  const outcomeCases = new Set(outcomeOneof?.fields.map((f) => f.localName) ?? []);
  if (expectation.outcome !== undefined) {
    const raw = expectation.outcome;
    if (raw.startsWith('refusal:')) {
      const code = raw.slice('refusal:'.length);
      if (!outcomeCases.has('refusal')) {
        throw new TypeError(`${label}: ${method.output.typeName} has no refusal outcome`);
      }
      if (!REFUSAL_CODES.has(code)) {
        throw new TypeError(`${label}: unknown refusal code "${code}"`);
      }
    } else if (!outcomeCases.has(raw)) {
      const allowed = [...outcomeCases].join(', ');
      throw new TypeError(`${label}: unknown outcome "${raw}" for ${method.output.typeName} (expected one of: ${allowed})`);
    }
  }
  for (const branch of expectation.anyOf ?? []) {
    validateExpectationOutcome(branch, method, label);
  }
}

function compileScenario(
  scenario: ConformanceScenarioFixture,
  defaults: ConformanceFixtureDefaults,
  definitions: readonly ServiceDefinition[],
  byName: ReadonlyMap<string, ServiceDefinition>,
  byTypeName: ReadonlyMap<string, ServiceDefinition>,
  methodsByService: ReadonlyMap<string, ReadonlyMap<string, DescMethod>>,
  definitionOrder: ReadonlyMap<string, number>,
): CompiledConformanceScenario {
  if (!scenario.name || typeof scenario.name !== 'string') {
    throw new TypeError('conformance scenario requires a non-empty name');
  }
  if (!Array.isArray(scenario.steps) || scenario.steps.length === 0) {
    throw new TypeError(`conformance scenario "${scenario.name}" requires at least one step`);
  }

  const baseScope: Record<string, unknown> = {
    run: 'sample00',
    runPadA: 'sample00'.padEnd(64, 'a'),
    runPadB: 'sample00'.padEnd(64, 'b'),
    now: 1_700_000_000,
    resource: 'https://conformance.example/mcp',
    merchantResource: 'https://conformance-merchant.example/mcp',
    processorIssuer: 'https://conformance-processor.example/client',
    defaults,
    vars: {},
  };
  const resolvedVars: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(scenario.vars ?? {})) {
    resolvedVars[k] = resolveTemplates(v, {...baseScope, vars: resolvedVars}, () => 'placeholder');
  }
  const sampleScope = {...baseScope, vars: resolvedVars};

  const compiledSteps: CompiledConformanceStep[] = [];
  const unconditionalServices = new Set<string>();
  let firstDef: ServiceDefinition | undefined;

  for (const [index, step] of scenario.steps.entries()) {
    const label = `conformance fixture "${scenario.name}" step ${index}`;
    const def = byName.get(step.service) ?? byTypeName.get(step.service);
    if (!def) {
      const valid = definitions.map((d) => d.name).join(', ');
      throw new TypeError(`${label}: unknown service "${step.service}" (expected one of: ${valid})`);
    }
    const method = methodsByService.get(def.typeName)?.get(step.method);
    if (!method) {
      const valid = def.methods.map((m) => m.name).join(', ');
      throw new TypeError(`${label}: unknown method "${step.method}" on ${def.name} (expected one of: ${valid})`);
    }
    if (!firstDef) firstDef = def;
    if (step.when === undefined) unconditionalServices.add(def.typeName);

    const sampleReq = resolveTemplates(step.request, sampleScope, () => 'placeholder');
    try {
      fromJson(method.input, sampleReq as ProtoJsonValue);
    } catch (err) {
      throw new TypeError(
        `${label} (${def.name}.${method.name}): request does not match ${method.input.typeName}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    validateExpectationOutcome(step.expect, method, `${label} (${def.name}.${method.name})`);
    compiledSteps.push(
      Object.freeze({
        fixture: Object.freeze({
          ...step,
          path: `/${def.typeName}/${method.name}`,
        }),
        definition: def,
        method,
      }),
    );
  }

  const derivedServices = [...unconditionalServices].sort(
    (a, b) => (definitionOrder.get(a) ?? 0) - (definitionOrder.get(b) ?? 0),
  );
  if (derivedServices.length === 0 && firstDef) derivedServices.push(firstDef.typeName);

  return Object.freeze({
    name: scenario.name,
    description: scenario.description,
    domain: scenario.domain ?? firstDef!.domain,
    services: Object.freeze(derivedServices),
    ...(scenario.generatedFrom !== undefined ? {generatedFrom: scenario.generatedFrom} : {}),
    vars: Object.freeze({...scenario.vars}),
    steps: Object.freeze(compiledSteps),
  });
}

/**
 * Compiles and validates a `ConformanceFixtureSuite` against `SERVICE_DEFINITIONS`, auto-generating the per-service
 * `rpcs.<ServiceName>` liveness scenarios and verifying every behavioral scenario step against protobuf descriptors.
 */
export function compileConformanceSuite(
  definitions: readonly ServiceDefinition[] = SERVICE_DEFINITIONS,
  suite: ConformanceFixtureSuite = CONFORMANCE_FIXTURES,
): CompiledConformanceSuite {
  const byName = new Map<string, ServiceDefinition>();
  const byTypeName = new Map<string, ServiceDefinition>();
  const methodsByService = new Map<string, Map<string, DescMethod>>();
  const definitionOrder = new Map<string, number>();

  for (const [index, def] of definitions.entries()) {
    byName.set(def.name, def);
    byTypeName.set(def.typeName, def);
    definitionOrder.set(def.typeName, index);
    const methods = new Map<string, DescMethod>();
    for (const m of def.service.methods) methods.set(m.name, m);
    methodsByService.set(def.typeName, methods);
  }

  const rpcFixtures = buildServiceRpcFixtures(definitions);
  const rpcScenarios = Object.freeze(
    rpcFixtures.map((s) =>
      compileScenario(s, suite.defaults, definitions, byName, byTypeName, methodsByService, definitionOrder),
    ),
  );

  const seenNames = new Set<string>(rpcScenarios.map((s) => s.name));
  seenNames.add('unauthenticated');
  const behavioralScenarios = Object.freeze(
    suite.scenarios.map((s) => {
      if (seenNames.has(s.name)) {
        throw new TypeError(`duplicate conformance scenario name "${s.name}"`);
      }
      seenNames.add(s.name);
      return compileScenario(s, suite.defaults, definitions, byName, byTypeName, methodsByService, definitionOrder);
    }),
  );

  return Object.freeze({
    defaults: suite.defaults,
    rpcScenarios,
    behavioralScenarios,
  });
}

/**
 * Generates a self-contained, JSON-serializable `ConformanceFixtureSuite` combining the `rpcs.<ServiceName>`
 * fixtures generated from `SERVICE_DEFINITIONS` with the chained behavioral fixtures from `fixtures.json`,
 * optionally filtered to specific services or a protocol domain.
 */
export function generateConformanceFixtures(filter?: {
  services?: readonly string[];
  domain?: ServiceDomain | 'all';
  definitions?: readonly ServiceDefinition[];
  suite?: ConformanceFixtureSuite;
}): ConformanceFixtureSuite {
  const definitions = filter?.definitions ?? SERVICE_DEFINITIONS;
  const baseSuite = filter?.suite ?? CONFORMANCE_FIXTURES;
  const compiled = compileConformanceSuite(definitions, baseSuite);

  const hasServices = filter?.services !== undefined && filter.services.length > 0;
  const hasDomain = filter?.domain !== undefined && filter.domain !== 'all';
  let target: Set<string> | null = null;
  if (hasServices || hasDomain) {
    target = new Set<string>();
    const byShort = new Map(definitions.map((d) => [d.name, d.typeName]));
    const byFull = new Set(definitions.map((d) => d.typeName));
    if (hasDomain) {
      const validDomains = [...new Set(definitions.map((d) => d.domain))];
      if (!validDomains.includes(filter.domain as ServiceDomain)) {
        throw new RangeError(`unknown domain "${String(filter.domain)}"; expected one of: ${validDomains.join(', ')}, all`);
      }
      for (const def of definitions) {
        if (def.domain === filter.domain) target.add(def.typeName);
      }
    }
    if (hasServices) {
      for (const raw of filter.services!) {
        const trimmed = raw.trim();
        const resolved = byFull.has(trimmed) ? trimmed : byShort.get(trimmed);
        if (!resolved) {
          throw new RangeError(`unknown service "${raw}"; expected one of: ${definitions.map((d) => d.name).join(', ')}`);
        }
        target.add(resolved);
      }
    }
  }

  const allScenarios = [...compiled.rpcScenarios, ...compiled.behavioralScenarios]
    .filter((s) => (!target ? true : s.services.every((svc) => target.has(svc))))
    .map(
      (s): ConformanceScenarioFixture => ({
        name: s.name,
        description: s.description,
        domain: s.domain,
        services: [...s.services],
        ...(s.generatedFrom !== undefined ? {generatedFrom: s.generatedFrom} : {}),
        ...(Object.keys(s.vars).length > 0 ? {vars: {...s.vars}} : {}),
        steps: s.steps.map((st) => ({...st.fixture})),
      }),
    );

  return deepFreeze({
    schemaVersion: baseSuite.schemaVersion,
    defaults: baseSuite.defaults,
    scenarios: allScenarios,
  });
}
