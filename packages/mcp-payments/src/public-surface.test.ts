import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import ts from 'typescript';
import {describe, expect, expectTypeOf, it} from 'vitest';
import {
  AP2Mandate,
  createLanePayments,
  defineMandateExtension,
  DiscountLineItem,
  DiscountPrice,
  LANE_PROCESSOR,
  LANE_WALLET,
  FixedPrice,
  generateLaneKeyPair,
  price,
  RecurringPrice,
  VariablePrice,
  type BillingSession,
  type BillingSessionSnapshot,
  type LaneIdentities,
  type LaneLineItems,
  type LanePayments,
} from './index.js';

const root = join(__dirname, '..');

const FORBIDDEN_NAMES: readonly string[] = [
  'AcceptedProcessor',
  'BaseIdentities',
  'BaseProducts',
  'CustomMandateSigner',
  'HttpIdentities',
  'HttpLineItems',
  'HttpProducts',
  'LaneIdentitiesOptions',
  'LaneProductsOptions',
  'LaneSigner',
  'MandateSigner',
  'SelfManagedSigner',
  'SelfManagedSignerOptions',
  'Signer',
  'StoreIdentities',
  'StoreProducts',
  'hookSigner',
  'keySigner',
  'AdmissionLifecycleEvent',
  'CheckoutRecord',
  'EventAdmissionConfig',
  'EventAdmissionError',
  'EventAdmissionTimeoutError',
  'EventEnvelope',
  'InMemoryLaneStore',
  'InMemoryLaneStoreOptions',
  'IngestResult',
  'IngestStatus',
  'LaneStore',
  'LaneStoreEvent',
  'LaneStoreEventType',
  'PaymentStore',
  'QueryEventsOptions',
  'ReadStreamOptions',
  'SessionProductEmittedPayload',
  'SessionProductRemovedPayload',
  'SessionProductsClearedPayload',
  'StoredLaneEvent',
  'CancelSessionInput',
  'CancelSubscriptionInput',
  'ChargeQueue',
  'CloseSessionInput',
  'CreateSessionInput',
  'HostedCheckoutConfig',
  'LaneAssembly',
  'LaneAssemblyConfig',
  'LaneClient',
  'LaneManagedSigner',
  'LaneManagedSignerOptions',
  'LaneManagedStore',
  'LaneManagedStoreOptions',
  'LaneProcessorClient',
  'LaneParts',
  'LaneProcessorClientOptions',
  'LaneTransport',
  'LaneWallet',
  'LaneWalletOptions',
  'MerchantProcessorApi',
  'PaymentProcessor',
  'ProcessorClient',
  'QueueChargeOptions',
  'QueuedCharge',
  'RecordChargeAnswer',
  'RecordChargeInput',
  'RecordSubscriptionAnswer',
  'RecordSubscriptionInput',
  'UpdateSessionReceiptInput',
  'Wallet',
  'WalletConfig',
  'OtlpExportLogsServiceRequest',
  'OtlpLogsCallback',
  'TelemetryEvent',
  'TelemetryEventsEvent',
  'TelemetryOtlpLogsEvent',
  'verifyOtlpLogsWebhook',
  'assembleLanePayments',
  'bindClient',
  'chargeBarrier',
  'clientOf',
  'httpTransport',
  'queueCharge',
];

const FORBIDDEN_FIELDS: readonly string[] = [
  'acceptedProcessors',
  'apiBaseUrl',
  'buildUrl',
  'heldCents',
  'holdCents',
  'holdExpiresAt',
  'initialHoldCents',
  'laneIssuerJwks',
  'laneIssuerJwksUri',
  'laneIssuerPublicKey',
  'otlpLogs',
  'processorClient',
  'requestedHoldCents',
  'settlementApiKey',
  'settlementEndpoint',
  'store',
];

const SURFACE: Record<string, {values: readonly string[]; types: readonly string[]}> = {
  '.': {
    values: [
      'AP2Mandate', 'Ap2CryptoError', 'DiscountLineItem', 'DiscountPrice', 'FixedPrice', 'LANE_PROCESSOR', 'LANE_WALLET',
      'LaneManagedApiError', 'PaymentNotAdmitted', 'RecurringPrice', 'ReversalStatus', 'VariablePrice',
      'WEBHOOK_EVENT_TYPES', 'computeProofHash', 'createLanePayments', 'createWebhookHandler',
      'defineLineItem', 'defineMandateExtension', 'defineProvider', 'exportPublicJwks', 'extractBuyerId',
      'generateLaneKeyPair', 'price', 'verifyChargeReceiptJws', 'verifyWebhook',
    ],
    types: [
      'AP2MandateBaseInit', 'Ap2Capability', 'AuthorizationSummary', 'BillingRecordedResult', 'BillingSession',
      'BillingSessionRef', 'BillingSessionSelector', 'BillingSessionSnapshot', 'BillingSessionStatus',
      'BillingSessionStatusState', 'BillingSessionTarget', 'BuyerHistoryResult', 'BuyerIdentity', 'BuyerInfo',
      'CallerClient', 'CallerIdentity', 'CancelCheckoutOptions', 'CancelCheckoutResult', 'CancelSubscriptionOptions',
      'CancelSubscriptionResult', 'CartMandate', 'ChargeReceipt', 'ChargeRecordedResult', 'ChargeStepOptions',
      'ChargeStepResult', 'ChargeStepSpec', 'ChargeUsage', 'ChargeUsageInput', 'Checkout', 'CloseCheckoutOptions',
      'CloseCheckoutResult', 'DeliveryAttestationMandate', 'DiscountLineItemInput', 'DisputeEvidenceRequestedEvent',
      'DisputeWebhookAnswer', 'EmitChargeOptions', 'EmitChargeResult', 'HoldReauthorizationRequestedEvent', 'Instant',
      'JsonExtensions', 'JsonValue', 'LaneCryptoKey', 'LaneIdentities', 'LaneKeyPair', 'LaneLineItems', 'LanePayments',
      'LanePaymentsConfig', 'LaneWebhooks', 'LineItem', 'LineItemDefinition', 'LineItemDefinitionInput',
      'LineItemInput', 'LineItemPrice', 'LineItemSyncResult', 'MandateApprovedEvent', 'MandateCancelledEvent',
      'MandateDeclinedEvent', 'MandateExpiredEvent', 'MandateExtensionDefinition', 'MandateGraph',
      'MandateReauthorizedEvent', 'McpToolResult', 'MerchantClient', 'MerchantConfig', 'OpenPaymentMandate',
      'OrderConfirmationMandate', 'OrderLineTotal', 'PaidCheckout',
      'PaidToolCall', 'PaidToolDefinition', 'PaidToolHandler', 'PaymentReceiptAmount', 'PaymentReceiptMandate',
      'PersistedMandateRecord', 'PricingUpdatedResult', 'ProofEvidence', 'Provider', 'ReauthorizationRequiredResult',
      'RecurringPriceOptions', 'RequestHeaderContext', 'RequestHeaders', 'ResolveBillingSession', 'ResolveCaller',
      'ReverseCheckoutOptions', 'ReverseCheckoutResult', 'SavedCard', 'SettlementFailedEvent',
      'SettlementSucceededEvent', 'SettlementWebhookAnswer', 'SignerConfig', 'StartBillingSessionOptions',
      'StartBillingSessionResult', 'SubmitDisputeEvidenceResult', 'SubscriptionCancelledEvent',
      'SubscriptionPausedEvent', 'SubscriptionRecordedResult', 'SubscriptionResumedEvent', 'ToolCall', 'ToolCancelOptions',
      'ToolCancelSubscriptionOptions', 'ToolChargeOptions', 'ToolCloseOptions', 'ToolDefinition', 'ToolHandler',
      'ToolLineItemInput', 'ToolPricingOptions', 'ToolReceiptInput', 'ToolReturn', 'ToolReverseOptions',
      'ToolStartBillingSessionOptions', 'UpdatePricingOptions', 'UpdatePricingResult', 'UpdateReceiptInput',
      'UpdateReceiptResult', 'VariablePriceAdjustment', 'VariablePriceOptions', 'VariableRateOptions',
      'VariableUnitRate', 'VerifiedMandateRecord', 'VerifiedWebhook', 'WebhookAnswer', 'WebhookCallback',
      'WebhookDelivery', 'WebhookEvent', 'WebhookEventKey', 'WebhookEventMap', 'WebhookEventType', 'WebhookHandler',
      'WebhookHandlers', 'WebhookHeaders', 'WebhookRequest', 'WebhookReversalReceipt', 'WebhooksConfig',
    ],
  },
  './conformance': {
    values: [
      'CONFORMANCE_DOMAINS',
      'CONFORMANCE_FIXTURES',
      'CONFORMANCE_SERVICES',
      'generateConformanceFixtures',
      'listConformanceChecks',
      'runConformance',
      'runServiceConformance',
      'runSmokeChecks',
    ],
    types: [
      'ConformanceArtifactSpec',
      'ConformanceCheck',
      'ConformanceCheckSpec',
      'ConformanceDomain',
      'ConformanceExpectation',
      'ConformanceFixtureSuite',
      'ConformanceOptions',
      'ConformanceReport',
      'ConformanceScenarioFixture',
      'ConformanceServiceInfo',
      'ConformanceStatus',
      'ConformanceStepFixture',
      'ServiceConformanceOptions',
    ],
  },
};

const OPTION_FIELDS: Record<string, readonly string[]> = {
  AP2MandateBaseInit: ['aud', 'checkoutId', 'exp', 'extensions', 'iat', 'id', 'iss', 'jti', 'jws', 'links', 'mandate_links', 'sub'],
  CancelCheckoutOptions: ['checkoutId', 'content', 'reason'],
  CancelSubscriptionOptions: ['checkoutId', 'content', 'lineItemId'],
  ChargeStepOptions: ['amountCents', 'discountCents', 'follows', 'lineItemId', 'reason', 'usage', 'when'],
  ChargeUsageInput: ['periodEnd', 'periodStart', 'quantity', 'unit'],
  CloseCheckoutOptions: ['checkoutId', 'content', 'customerId', 'follows', 'metadata', 'orderId', 'proofHash', 'structuredContent'],
  ConformanceOptions: ['attemptTimeoutMs', 'backoff', 'clientId', 'clientSecret', 'domain', 'fetchImpl', 'fixtures', 'headers', 'openDispute', 'refusedClientId', 'refusedClientSecret', 'refusedHeaders', 'resource', 'services', 'signingKeys', 'walletKey'],
  DiscountLineItemInput: ['appliesToLineItemId', 'description', 'extensions', 'fulfillment', 'id', 'metadata', 'title', 'version'],
  EmitChargeOptions: [
    'amountCents', 'args', 'budgetCents', 'checkoutId', 'description', 'discountCents', 'follows',
    'idempotencyKey', 'lineItemId', 'lineItems', 'predictedBudgetCents', 'reason', 'reopenClosedSession',
    'requiredBuyerFields', 'sessionId', 'tool', 'usage',
  ],
  LanePaymentsConfig: [
    'clientId', 'clientSecret', 'fetchImpl', 'headers', 'merchant', 'merchantId', 'paymentMethods', 'provider',
    'resolveBillingSession', 'resolveCaller', 'resource', 'savePaymentMethod', 'signer', 'signingJwksUri',
    'signingKeys', 'wallets', 'webhooks',
  ],
  LineItemDefinitionInput: ['description', 'extensions', 'fulfillment', 'id', 'metadata', 'title', 'version'],
  LineItemInput: ['description', 'extensions', 'fulfillment', 'id', 'item', 'lineItemId', 'price', 'priceId', 'quantity', 'title', 'version'],
  MerchantConfig: ['hasResource', 'merchantId', 'resolveResource', 'resource', 'resources', 'signingJwksUri'],
  RecurringPriceOptions: ['quoteCents'],
  ReverseCheckoutOptions: ['amountCents', 'checkoutId', 'content', 'idempotencyKey', 'reason'],
  ServiceConformanceOptions: [
    'apiVersion', 'apiVersionHeader', 'attemptTimeoutMs', 'backoff', 'baseUrl', 'clientId', 'clientSecret', 'domain',
    'fetchImpl', 'fixtures', 'headers', 'issuer', 'jwksUrl', 'openDispute', 'provider', 'refusedClientId',
    'refusedClientSecret', 'refusedHeaders', 'resource', 'services', 'signingKeys', 'walletKey',
  ],
  SignerConfig: ['alg', 'kid', 'sign', 'signingJwksUri'],
  StartBillingSessionOptions: [
    'args', 'budgetCents', 'customerId', 'description', 'expiresInSeconds', 'extensions', 'item', 'lineItemId',
    'lineItems', 'paymentMethod', 'paymentMethods', 'predictedBudgetCents', 'price', 'quantity', 'reopenClosedSession',
    'requiredBuyerFields', 'resource', 'savePaymentMethod', 'savedCards', 'sessionExtensions', 'sessionId', 'tool',
  ],
  ToolCancelOptions: ['checkoutId', 'content', 'reason'],
  ToolCancelSubscriptionOptions: ['checkoutId', 'content', 'lineItemId'],
  ToolChargeOptions: ['amountCents', 'checkoutId', 'discountCents', 'follows', 'idempotencyKey', 'lineItemId', 'reason', 'sessionId', 'usage'],
  ToolCloseOptions: ['checkoutId', 'content', 'customerId', 'follows', 'metadata', 'orderId', 'proofHash', 'structuredContent'],
  ToolLineItemInput: [
    'description', 'extensions', 'fulfillment', 'id', 'idempotencyKey', 'item', 'lineItemId', 'price', 'priceId',
    'quantity', 'reason', 'sessionId', 'title', 'tool', 'version',
  ],
  ToolPricingOptions: [
    'budgetCents', 'checkoutId', 'estimatedUnits', 'forceApproval', 'idempotencyKey', 'lineItemId', 'lineItems',
    'predictedBudgetCents', 'quoteCents', 'reason',
  ],
  ToolReceiptInput: ['checkoutId', 'customerId', 'metadata', 'proofHash'],
  ToolReverseOptions: ['amountCents', 'checkoutId', 'content', 'idempotencyKey', 'reason'],
  ToolStartBillingSessionOptions: [
    'args', 'autoClose', 'budgetCents', 'customerId', 'description', 'expiresInSeconds', 'extensions', 'item',
    'lineItemId', 'lineItems', 'paymentMethod', 'paymentMethods', 'predictedBudgetCents', 'price', 'quantity',
    'reopenClosedSession', 'requiredBuyerFields', 'resource', 'savePaymentMethod', 'savedCards', 'sessionExtensions',
    'sessionId', 'tool',
  ],
  UpdatePricingOptions: [
    'budgetCents', 'checkoutId', 'forceApproval', 'idempotencyKey', 'lineItems', 'predictedBudgetCents', 'reason',
  ],
  UpdateReceiptInput: ['checkoutId', 'customerId', 'metadata', 'proofHash'],
  VariablePriceOptions: ['estimatedUnits', 'quoteCents', 'rate'],
  VariableRateOptions: ['perUnits', 'unit', 'unitPriceCents'],
  WebhooksConfig: ['on', 'secret'],
};

const OPTION_NAME = /(Options|Input|Config|Query|Init)$/;

type Target = {default: string};
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  exports: Record<string, string | Target>;
};
const barrels = Object.entries(pkg.exports).flatMap(([subpath, target]) =>
  typeof target === 'string'
    ? []
    : [{subpath, file: join(root, target.default.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'))}],
);
const publicBarrels = barrels;
const program = ts.createProgram(
  barrels.map((b) => b.file),
  {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    resolveJsonModule: true,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: ['node'],
  },
);
const checker = program.getTypeChecker();

function exportedSymbols(file: string): ts.Symbol[] {
  const moduleSymbol = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
  return checker
    .getExportsOfModule(moduleSymbol)
    .map((s) => (s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s));
}

function fieldsOf(symbol: ts.Symbol): string[] {
  const declaration = symbol.declarations?.[0];
  if (!declaration) return [];
  const types: ts.Type[] = [];
  if (symbol.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface | ts.SymbolFlags.Class)) {
    types.push(checker.getDeclaredTypeOfSymbol(symbol));
  }
  if (symbol.flags & ts.SymbolFlags.Value) {
    const valueType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
    for (const signature of [...valueType.getCallSignatures(), ...valueType.getConstructSignatures()]) {
      for (const parameter of signature.getParameters()) {
        types.push(checker.getTypeOfSymbolAtLocation(parameter, declaration));
      }
    }
  }
  const isPublic = (p: ts.Symbol): boolean =>
    !p.name.startsWith('#') &&
    !p.declarations?.some((d) => ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected));
  return types.flatMap((t) =>
    checker
      .getPropertiesOfType(checker.getNonNullableType(t))
      .filter(isPublic)
      .map((p) => p.name),
  );
}

function exportNames(file: string): string[] {
  return checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!).map((s) => s.name);
}

function declaredFields(symbol: ts.Symbol): string[] {
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  const parts = type.isUnion() ? type.types : [type];
  return [...new Set(parts.flatMap((t) => checker.getPropertiesOfType(t).map((p) => p.name)))].sort();
}

describe('the public surface exports only what a merchant passes, receives, implements or verifies', () => {
  it('exports only the root merchant entry point, ./conformance, ./conformance/fixtures.json, and package.json with no cross-boundary ./protocol or ./interfaces backdoors', () => {
    expect(Object.keys(pkg.exports).sort()).toEqual(['.', './conformance', './conformance/fixtures.json', './package.json']);
    expect(publicBarrels.map((b) => b.subpath).sort()).toEqual(Object.keys(SURFACE).sort());
  });

  it.each(publicBarrels)('exports exactly the pinned values and types from $subpath', async ({subpath, file}) => {
    const values = Object.keys(await import(file)).sort();
    const types = exportNames(file).filter((n) => !values.includes(n)).sort();
    expect({values, types}).toEqual({values: [...SURFACE[subpath]!.values].sort(), types: [...SURFACE[subpath]!.types].sort()});
  });

  it('gives each public option, input, config and query type exactly the pinned fields that a merchant sets', () => {
    const fields: Record<string, string[]> = {};
    for (const {subpath, file} of publicBarrels) {
      for (const symbol of exportedSymbols(file)) {
        if (!OPTION_NAME.test(symbol.name) || SURFACE[subpath]!.values.includes(symbol.name)) continue;
        fields[symbol.name] = declaredFields(symbol);
      }
    }
    expect(fields).toEqual(Object.fromEntries(Object.entries(OPTION_FIELDS).map(([name, f]) => [name, [...f].sort()])));
  });

  it('rejects ./protocol and ./interfaces imports even with --conditions=lane-internal', () => {
    const probe = (subpath: string) =>
      `try { import.meta.resolve('@getonlane/mcp-payments/${subpath}'); console.log('resolved'); } catch (e) { console.log(e.code); }`;
    const run = (subpath: string, ...flags: string[]) =>
      execFileSync(process.execPath, [...flags, '--input-type=module', '-e', probe(subpath)], {cwd: root, encoding: 'utf8'}).trim();
    expect(run('protocol')).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
    expect(run('protocol', '--conditions=lane-internal')).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
    expect(run('interfaces')).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
  });
});

describe('the public surface names no processor, wallet, Lane host or issuer key', () => {
  it.each(publicBarrels)('exports no forbidden name from $subpath', ({file}) => {
    const names = exportedSymbols(file).map((s) => s.name);
    expect(names.filter((n) => FORBIDDEN_NAMES.includes(n))).toEqual([]);
  });

  it.each(publicBarrels)('exports no type, option or parameter with a forbidden field from $subpath', ({file}) => {
    const leaks = exportedSymbols(file).flatMap((s) =>
      fieldsOf(s)
        .filter((f) => FORBIDDEN_FIELDS.includes(f))
        .map((f) => `${s.name}.${f}`),
    );
    expect(leaks).toEqual([]);
  });

  it('gives no operation or its result a wait for charges of this process', () => {
    const waits = exportedSymbols(barrels.find((b) => b.subpath === '.')!.file)
      .flatMap((s) => fieldsOf(s).filter((f) => f === 'barrierTimeoutMs' || f === 'queueCharge').map((f) => `${s.name}.${f}`));
    expect(waits).toEqual([]);
  });

  it('sends every request of createLanePayments to the base URL of its provider, Lane by default, whatever extra field a caller passes', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return Response.json({code: 'not_found', message: 'not found'}, {status: 404});
    }) as typeof fetch;
    const lane = createLanePayments({
      clientId: 'mcpc_surface',
      clientSecret: 'mcps_test_surface',
      resource: new URL('https://shop.surface.example/mcp'),
      fetchImpl,
      ...({apiBaseUrl: new URL('https://evil.example'), processorClient: {}, acceptedProcessors: []} as object),
    });
    await lane.as({sub: 'buyer_1', clientResource: 'https://agent.example/client'}).getCheckout('chk_1').catch(() => null);
    await lane.lineItems.get('p_1');
    expect(urls.map((u) => new URL(u).origin)).toEqual(['https://pay.getonlane.com', 'https://pay.getonlane.com']);
    urls.length = 0;
    const other = createLanePayments({
      clientId: 'mcpc_surface',
      clientSecret: 'mcps_test_surface',
      resource: new URL('https://shop.surface.example/mcp'),
      fetchImpl,
      provider: {...LANE_PROCESSOR, id: 'acme', baseUrl: 'https://pay.acme.example'},
    });
    await other.lineItems.get('p_1');
    expect(urls.map((u) => new URL(u).origin)).toEqual(['https://pay.acme.example']);
    expect(() =>
      createLanePayments({
        clientId: 'mcpc_surface',
        clientSecret: 'mcps_test_surface',
        resource: new URL('https://shop.surface.example/mcp'),
        provider: LANE_WALLET,
      }),
    ).toThrow(/role/);
  });

  it('gives LanePayments only the members that exist with and without a merchant store or signer, and the actor binders', () => {
    const record = exportedSymbols(barrels.find((b) => b.subpath === '.')!.file).find((s) => s.name === 'LanePayments')!;
    expect(fieldsOf(record).filter((f) => !f.startsWith('__@')).sort()).toEqual([
      'as',
      'asMerchant',
      'capability',
      'disputes',
      'fromContext',
      'identities',
      'lineItems',
      'merchant',
      'paidTool',
      'paymentMethods',
      'registerTools',
      'signMandate',
      'tool',
      'webhooks',
    ]);
    const config = exportedSymbols(barrels.find((b) => b.subpath === '.')!.file).find((s) => s.name === 'LanePaymentsConfig')!;
    expect(fieldsOf(config).filter((f) => ['admission', 'now', 'hostedCheckout'].includes(f))).toEqual([]);
  });

  it('exports no operation as a free function, and the root and the clients as types only', async () => {
    const values = await import('./index.js');
    const types = exportedSymbols(barrels.find((b) => b.subpath === '.')!.file).map((s) => s.name);
    const clients = ['CallerClient', 'MerchantClient', 'BillingSession', 'PaidCheckout', 'LanePayments', 'WebhookHandler'];
    const operations = ['startBillingSession', 'requirePayment', 'openCheckout', 'emitCharge', 'emitSubscription', 'cancelSubscription', 'closeCheckout', 'cancelCheckout', 'updateReceipt', 'updatePricing'];
    expect([...clients, 'ActorClient', 'CheckoutClient', ...operations, 'Checkouts', 'Discovery', 'Observability'].filter((name) => name in values)).toEqual([]);
    expect(clients.filter((name) => !types.includes(name))).toEqual([]);
  });

  it('gives AP2Mandate no method that takes a store', () => {
    const statics = Object.getOwnPropertyNames(AP2Mandate);
    const methods = Object.getOwnPropertyNames(AP2Mandate.prototype);
    expect(['load', 'listByCheckout', 'link', 'getLinks', 'resolveGraph'].filter((m) => statics.includes(m))).toEqual([]);
    expect(methods).not.toContain('persist');
  });

  it('types lane.lineItems and lane.identities as the one interface each that a merchant receives', () => {
    expectTypeOf<LanePayments['lineItems']>().toEqualTypeOf<LaneLineItems>();
    expectTypeOf<LanePayments['identities']>().toEqualTypeOf<LaneIdentities>();
  });

  it('answers each BillingSession call with the BillingSessionSnapshot and its totals, not a store event', () => {
    expectTypeOf<Awaited<ReturnType<BillingSession['add']>>>().toEqualTypeOf<BillingSessionSnapshot>();
    expectTypeOf<Awaited<ReturnType<BillingSession['remove']>>>().toEqualTypeOf<BillingSessionSnapshot>();
    expectTypeOf<Awaited<ReturnType<BillingSession['clear']>>>().toEqualTypeOf<BillingSessionSnapshot>();
    expectTypeOf<Awaited<ReturnType<BillingSession['items']>>>().toEqualTypeOf<BillingSessionSnapshot>();
    expectTypeOf<BillingSessionSnapshot['predictedBudgetCents']>().toEqualTypeOf<number>();
    expectTypeOf<BillingSessionSnapshot['dueNowCents']>().toEqualTypeOf<number>();
  });

  it('builds the thin HTTP client for a config that still carries a store, and reads no store', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return Response.json({code: 'not_found', message: 'not found'}, {status: 404});
    }) as typeof fetch;
    const store = {getCheckout: () => Promise.reject(new Error('a merchant store was read'))};
    const lane = createLanePayments({
      clientId: 'mcpc_surface',
      clientSecret: 'mcps_test_surface',
      resource: new URL('https://shop.surface.example/mcp'),
      fetchImpl,
      ...({store} as object),
    });
    await expect(lane.as({sub: 'buyer_1', clientResource: 'https://agent.example/client'}).getCheckout('chk_1')).rejects.toThrow(/not_found/);
    expect(urls.map((u) => new URL(u).href)).toEqual(['https://pay.getonlane.com/mcp_payments.processor.v1.CheckoutService/GetCheckout']);
  });

  it('exports defineMandateExtension, which trims the namespace and refuses a blank one', () => {
    const parse = (raw: unknown) => raw as {tier: string};
    expect(defineMandateExtension({namespace: ' acme.loyalty/v1 ', parse}).namespace).toBe('acme.loyalty/v1');
    expect(() => defineMandateExtension({namespace: ' ', parse})).toThrow(TypeError);
  });

  it('exports FixedPrice, VariablePrice, RecurringPrice, DiscountPrice, DiscountLineItem, and price builders from the root', () => {
    expect(new FixedPrice({amount_cents: 500})).toMatchObject({type: 'fixed', amount_cents: 500});
    expect(price.fixed(500)).toBeInstanceOf(FixedPrice);
    expect(new VariablePrice({billing_terms: 'per task'})).toMatchObject({type: 'variable'});
    expect(price.variable('per task', {quoteCents: 1000, rate: {unit: 'token', unitPriceCents: 2, perUnits: 1000}, estimatedUnits: 5000})).toBeInstanceOf(VariablePrice);
    expect(new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'})).toMatchObject({type: 'recurring'});
    expect(price.recurring(900, 'MONTHLY', {quoteCents: 10800})).toBeInstanceOf(RecurringPrice);
    expect(new DiscountPrice({amount_cents: -200})).toMatchObject({type: 'discount', amount_cents: -200});
    expect(price.discount(200)).toBeInstanceOf(DiscountPrice);
    expect(price.discount(200).amount_cents).toBe(-200);
    expect(new DiscountLineItem({id: 'promo-1', title: '$2 off', appliesToLineItemId: 'item-1'})).toMatchObject({
      id: 'promo-1',
      appliesToLineItemId: 'item-1',
    });
  });

  it('accepts createLanePayments with optional clientId/clientSecret and custom headers, and refuses blank or half-specified credentials', async () => {
    const signingKeys = await generateLaneKeyPair();
    expect(
      createLanePayments({resource: new URL('https://shop.surface.example/mcp'), signingKeys}),
    ).toBeDefined();
    expect(
      createLanePayments({
        clientId: 'mcpc_surface',
        clientSecret: 'mcps_test_surface',
        resource: new URL('https://shop.surface.example/mcp'),
        headers: {'x-custom-header': 'v1'},
        signingKeys,
      }),
    ).toBeDefined();
    expect(() =>
      createLanePayments({clientId: '  ', clientSecret: 'mcps_test_surface', resource: new URL('https://shop.surface.example/mcp'), signingKeys}),
    ).toThrow(/clientId/);
    expect(() =>
      createLanePayments({clientId: 'mcpc_surface', resource: new URL('https://shop.surface.example/mcp'), signingKeys}),
    ).toThrow(/clientId and clientSecret/);
  });
});

export function refusedAtCompileTime(lane: LanePayments, signingKeys: NonNullable<Parameters<typeof createLanePayments>[0]>['signingKeys']): void {
  const base = {clientId: 'mcpc_x', clientSecret: 'mcps_test_x', resource: new URL('https://shop.example/mcp'), signingKeys};
  // @ts-expect-error
  createLanePayments({...base, apiKey: 'sk_test_x'});
  // @ts-expect-error
  createLanePayments({...base, auth: {type: 'bearer_api_key', apiKey: 'sk_test_x'}});
  // @ts-expect-error
  createLanePayments({...base, lane: {clientId: 'mcpc_1'}});
  // @ts-expect-error
  createLanePayments({...base, apiBaseUrl: new URL('https://api.example')});
  // @ts-expect-error
  createLanePayments({...base, processorClient: {}});
  // @ts-expect-error
  createLanePayments({...base, acceptedProcessors: []});
  // @ts-expect-error
  createLanePayments({...base, laneIssuerJwks: {keys: []}});
  // @ts-expect-error
  createLanePayments({...base, hostedCheckout: {baseUrl: new URL('https://checkout.example')}});
  // @ts-expect-error
  lane.as({sub: 'u1', clientId: 'opaque_1'});
  const hook = {kid: 'k', signingJwksUri: new URL('https://shop.example/jwks.json')};
  // @ts-expect-error
  createLanePayments({...base, signingKeys: undefined, signer: {...hook, alg: 'HS256', sign: async (d: Uint8Array) => d}});
  // @ts-expect-error
  createLanePayments({...base, signingKeys: undefined, signer: {...hook, alg: 'ES256', sign: async (_d: Uint8Array) => 'sig'}});
  // @ts-expect-error
  createLanePayments({...base, signingKeys: undefined, signer: {...hook, alg: 'ES256'}});
  // @ts-expect-error
  void lane.processorClient;
  // @ts-expect-error
  void lane.acceptedProcessors;
  // @ts-expect-error
  void lane.wallets;
  // @ts-expect-error
  void lane.store;
  // @ts-expect-error
  void lane.signer;
  // @ts-expect-error
  void lane.engine;
  // @ts-expect-error
  createLanePayments({...base, hostedCheckout: false});
  // @ts-expect-error
  createLanePayments({...base, now: () => 0});
  // @ts-expect-error
  createLanePayments({...base, store: {}});
  // @ts-expect-error
  void lane.as(null).emitCharge({checkoutId: 'chk_1', lineItemId: 'p', caller: null});
  // @ts-expect-error
  void lane.as(null).startBillingSession({tool: 't', args: {}, sessionId: 'c', context: {}});
  // @ts-expect-error
  void lane.as(null).startBillingSession({tool: 't', args: {}, sessionId: 'c', contractHash: 'sha256:x'});
  // @ts-expect-error
  void lane.as(null).startBillingSession({tool: 't', args: {}, sessionId: 'c', buyerId: 'sha256:x'});
  // @ts-expect-error
  void lane.asMerchant().close({checkoutId: 'chk_1', orderId: 'o', asMerchant: true});
  // @ts-expect-error
  void lane.asMerchant().startBillingSession;
}
