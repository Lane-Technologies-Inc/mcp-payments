import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import ts from 'typescript';
import {describe, expect, expectTypeOf, it} from 'vitest';
import {AP2Mandate, defineMandateExtension} from './ap2.js';
import {LANE_PROCESSOR, LANE_WALLET} from './providers.js';
import {generateLaneKeyPair} from './signing.js';
import {createLanePayments, DiscountLineItem, price, type Quote, type QuoteSnapshot, type LaneIdentities, type LaneLineItems, type LanePayments} from './index.js';
import {DiscountPrice, FixedPrice, RecurringPrice, VariablePrice} from './line-items/prices.js';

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
      'DiscountLineItem', 'LanePaymentsError', 'POPPY_PATH', 'PaymentNotAdmitted', 'WEBHOOK_EVENT_TYPES', 'computeProofHash', 'createLanePayments', 'createWebhookHandler',
      'defineLineItem', 'extractBuyerId', 'poppyManifest', 'price', 'verifyWebhook',
    ],
    types: [
      'Ap2Capability', 'AuthorizationSummary', 'BillingRecordedResult', 'BuyerHistoryResult',
      'BuyerIdentity', 'BuyerInfo', 'CallerClient', 'CallerIdentity', 'CancelCheckoutOptions', 'CancelCheckoutResult',
      'CancelSubscriptionOptions', 'CancelSubscriptionResult', 'ChargeRecordedResult',
      'BudgetOnly', 'ChargeStepOptions', 'ChargeStepResult', 'ChargeStepSpec', 'ChargeUsage', 'ChargeUsageInput', 'Checkout', 'CheckoutOptions',
      'CloseCheckoutOptions', 'CloseCheckoutResult', 'DiscountLineItemInput', 'DiscountPrice', 'FixedPrice',
      'DisputeEvidenceRequestedEvent', 'DisputeWebhookAnswer', 'EmitChargeOptions', 'EmitChargeResult', 'FreezeOptions', 'FrozenQuote',
      'HoldReauthorizationRequestedEvent', 'Instant', 'JsonExtensions', 'JsonValue', 'LaneIdentities',
      'LaneLineItems', 'LanePayments', 'LanePaymentsConfig', 'LanePaymentsErrorCode', 'LaneWebhooks', 'LineItem',
      'LineItemDefinition', 'LineItemDefinitionInput', 'LineItemInput', 'LineItemPrice', 'LineItemSyncResult',
      'MandateApprovedEvent', 'MandateCancelledEvent', 'MandateDeclinedEvent', 'MandateExpiredEvent',
      'MandateReauthorizedEvent', 'MandateRevokedEvent', 'McpToolResult', 'MerchantClient', 'MeteredPrice',
      'MeteredPriceOptions', 'OpenAmount', 'OpenPrice', 'PaidCheckout', 'PaidToolCall', 'PaidToolDefinition',
      'PaidToolHandler', 'PoppyManifest', 'PricingUpdatedResult', 'ProofEvidence', 'Quote', 'QuoteRef', 'QuoteSnapshot',
      'QuoteStatus', 'QuoteStatusState', 'QuoteTarget', 'ReauthorizationRequiredResult', 'RecurringPriceOptions',
      'ResolveCaller', 'ReverseCheckoutOptions', 'ReversalStatus',
      'RecurringPrice', 'ReverseCheckoutResult', 'SettlementFailedEvent', 'SettlementSucceededEvent',
      'SettlementWebhookAnswer', 'SubmitDisputeEvidenceResult',
      'SubscriptionCancelledEvent', 'SubscriptionPausedEvent', 'SubscriptionRecordedResult', 'SubscriptionResumedEvent',
      'ToolCall', 'ToolCancelOptions',
      'ToolCancelSubscriptionOptions', 'ToolChargeOptions', 'ToolCloseOptions', 'ToolDefinition', 'ToolHandler',
      'ToolPricingOptions', 'ToolReceiptInput', 'ToolReturn', 'ToolReverseOptions',
      'UpdateChargeReceiptInput', 'UpdateChargeReceiptResult', 'UpdatePricingOptions', 'UpdateReceiptInput',
      'UpdateReceiptResult', 'VariableBudget', 'VariableCharge', 'VariablePaidToolCall', 'VariablePaidToolDefinition',
      'VariablePaidToolHandler', 'VariablePrice', 'VariablePriceAdjustment', 'VariablePriceOptions',
      'VariableUnitRate', 'VerifiedWebhook', 'WalletOption', 'WebhookAnswer', 'WebhookCallback',
      'WebhookDelivery', 'WebhookEvent', 'WebhookEventKey', 'WebhookEventMap', 'WebhookEventType', 'WebhookHandler',
      'WebhookHandlers', 'WebhookHeaders', 'WebhookRequest', 'WebhookReversalReceipt', 'WebhooksConfig',
    ],
  },
  './ap2': {
    values: ['AP2Mandate', 'defineMandateExtension', 'verifyChargeReceiptJws'],
    types: [
      'AP2MandateBaseInit', 'CartMandate', 'ChargeReceipt', 'DeliveryAttestationMandate', 'MandateExtensionDefinition',
      'MandateGraph', 'OpenPaymentMandate', 'OrderConfirmationMandate', 'OrderLineTotal', 'PaymentReceiptAmount',
      'PaymentReceiptMandate', 'PersistedMandateRecord', 'VerifiedMandateRecord',
    ],
  },
  './quote': {
    values: ['agentResult', 'computeProofHash', 'createLanePayments'],
    types: [
      'AgentAnswer', 'CallerIdentity', 'CallerQuotes', 'CancelledSubscription', 'Charged', 'DeliverOptions', 'Ended',
      'FixedPrice', 'LanePayments', 'LaneQuotesConfig', 'McpToolResult', 'MeteredPrice', 'Paid', 'PaidLine',
      'PaidToolDefinition', 'PaidToolLine', 'PaidToolPrice', 'QuoteHandle', 'QuoteItem', 'QuoteLine', 'QuoteSnapshot', 'QuoteStatus', 'Receipt',
      'RecurringPrice', 'Refusal', 'Started', 'ToolPrice', 'VariablePrice',
    ],
  },
  './signing': {
    values: ['Ap2CryptoError', 'exportPublicJwks', 'generateLaneKeyPair'],
    types: ['LaneCryptoKey', 'LaneKeyPair', 'SignerConfig'],
  },
  './providers': {
    values: ['HOSTED_CARD_CHECKOUT', 'LANE_PROCESSOR', 'LANE_WALLET', 'defineProvider'],
    types: ['PaymentMethod', 'Provider', 'RequestHeaderContext', 'RequestHeaders'],
  },
  './providers/conformance': {
    values: [
      'CONFORMANCE_DOMAINS',
      'CONFORMANCE_SERVICES',
      'conformanceWebhookReceiver',
      'listConformanceChecks',
      'listWalletConformanceChecks',
      'runConformance',
      'runServiceConformance',
      'runSmokeChecks',
      'runWalletConformance',
    ],
    types: [
      'ConformanceCheck',
      'ConformanceCheckSpec',
      'ConformanceDomain',
      'ConformanceInstrument',
      'ConformanceOptions',
      'ConformanceReport',
      'ConformanceServiceInfo',
      'ConformanceStatus',
      'ConformanceWebhookReceiver',
      'LiveWalletProcessor',
      'ReceivedWebhook',
      'ServiceConformanceOptions',
      'WalletConformanceOptions',
      'WalletEnvironment',
      'WalletUnderTest',
    ],
  },
};

const OPTION_FIELDS: Record<string, readonly string[]> = {
  DeliverOptions: ['budgetCents', 'close', 'lines', 'unit'],
  LaneQuotesConfig: ['clientId', 'clientSecret', 'fetchImpl', 'headers', 'provider', 'resolveCallId', 'resolveCaller', 'resource', 'variableBudget'],
  AP2MandateBaseInit: ['aud', 'checkoutId', 'exp', 'extensions', 'iat', 'id', 'iss', 'jti', 'jws', 'links', 'mandate_links', 'sub'],
  CancelCheckoutOptions: ['checkoutId', 'content', 'reason'],
  CancelSubscriptionOptions: ['checkoutId', 'content', 'lineItemId'],
  ChargeStepOptions: ['amountCents', 'discountCents', 'follows', 'lineItemId', 'reason', 'usage', 'when'],
  ChargeUsageInput: ['periodEnd', 'periodStart', 'quantity', 'unit'],
  CloseCheckoutOptions: ['checkoutId', 'content', 'customerId', 'follows', 'metadata', 'orderId', 'proofHash', 'structuredContent'],
  ConformanceOptions: ['attemptTimeoutMs', 'backoff', 'clientId', 'clientSecret', 'domain', 'fetchImpl', 'headers', 'instrument', 'openDispute', 'refusedClientId', 'refusedClientSecret', 'refusedHeaders', 'resource', 'services', 'signingKeys', 'wallet', 'walletKey', 'walletWebhook'],
  DiscountLineItemInput: ['appliesToLineItemId', 'description', 'extensions', 'fulfillment', 'id', 'metadata', 'title', 'version'],
  CheckoutOptions: ['args', 'customerId', 'tool'],
  EmitChargeOptions: ['amountCents', 'checkoutId', 'discountCents', 'follows', 'idempotencyKey', 'lineItemId', 'proofHash', 'quoteId', 'reason', 'toolName', 'usage'],
  FreezeOptions: [
    'args', 'budget', 'expiresInSeconds', 'extensions', 'item', 'lineItemId', 'lineItems', 'maximumTotalCents',
    'newCheckout', 'price', 'quantity', 'quoteExtensions', 'requiredBuyerFields', 'resource', 'supportedPaymentMethods', 'tool',
  ],
  LanePaymentsConfig: [
    'clientId', 'clientSecret', 'fetchImpl', 'headers', 'merchantId', 'provider',
    'resolveCallId', 'resolveCaller', 'resource', 'resources', 'signer', 'signingJwksUri', 'signingKeys',
    'supportedPaymentMethods', 'variableBudget', 'webhooks',
  ],
  LineItemDefinitionInput: ['description', 'extensions', 'fulfillment', 'id', 'metadata', 'title', 'version'],
  MeteredPriceOptions: ['estimatedUnits', 'expectedCents', 'perUnits', 'unit', 'unitPriceCents'],
  LineItemInput: ['description', 'extensions', 'fulfillment', 'id', 'item', 'lineItemId', 'price', 'priceId', 'quantity', 'title', 'version'],
  RecurringPriceOptions: ['expectedCents'],
  ReverseCheckoutOptions: ['amountCents', 'checkoutId', 'content', 'idempotencyKey', 'reason'],
  ServiceConformanceOptions: [
    'apiVersion', 'apiVersionHeader', 'attemptTimeoutMs', 'backoff', 'baseUrl', 'clientId', 'clientSecret', 'domain',
    'fetchImpl', 'headers', 'instrument', 'issuer', 'jwksUrl', 'openDispute', 'provider', 'refusedClientId',
    'refusedClientSecret', 'refusedHeaders', 'resource', 'services', 'signingKeys', 'wallet', 'walletKey', 'walletWebhook',
  ],
  SignerConfig: ['alg', 'kid', 'sign', 'signingJwksUri'],
  ToolCancelOptions: ['checkoutId', 'content', 'reason'],
  ToolCancelSubscriptionOptions: ['checkoutId', 'content', 'lineItemId'],
  ToolChargeOptions: ['amountCents', 'checkoutId', 'discountCents', 'follows', 'idempotencyKey', 'lineItemId', 'quoteId', 'reason', 'usage'],
  ToolCloseOptions: ['checkoutId', 'content', 'customerId', 'follows', 'metadata', 'orderId', 'proofHash', 'structuredContent'],
  ToolPricingOptions: [
    'budgetCents', 'checkoutId', 'estimatedUnits', 'expectedCents', 'expectedTotalCents', 'forceApproval',
    'idempotencyKey', 'lineItemId', 'lineItems', 'reason',
  ],
  ToolReceiptInput: ['checkoutId', 'customerId', 'metadata', 'proofHash'],
  ToolReverseOptions: ['amountCents', 'checkoutId', 'content', 'idempotencyKey', 'reason'],
  UpdatePricingOptions: [
    'budgetCents', 'checkoutId', 'expectedTotalCents', 'forceApproval', 'idempotencyKey', 'lineItems', 'reason',
  ],
  UpdateReceiptInput: ['checkoutId', 'customerId', 'metadata', 'proofHash'],
  UpdateChargeReceiptInput: ['chargeReceiptId', 'checkoutId', 'proofHash'],
  VariablePriceOptions: ['expectedCents', 'maxCentsPerCharge'],
  WalletConformanceOptions: ['live', 'wallet'],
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
  it('exports only the root, ./ap2, ./quote, ./signing, ./providers, ./providers/conformance and package.json with no cross-boundary ./protocol or ./interfaces backdoors', () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([
      '.',
      './ap2',
      './package.json',
      './providers',
      './providers/conformance',
      './quote',
      './signing',
    ]);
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

  it('rejects ./protocol, ./interfaces and ./conformance imports even with --conditions=lane-internal', () => {
    const probe = (subpath: string) =>
      `try { import.meta.resolve('@getonlane/mcp-payments/${subpath}'); console.log('resolved'); } catch (e) { console.log(e.code); }`;
    const run = (subpath: string, ...flags: string[]) =>
      execFileSync(process.execPath, [...flags, '--input-type=module', '-e', probe(subpath)], {cwd: root, encoding: 'utf8'}).trim();
    expect(run('protocol')).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
    expect(run('protocol', '--conditions=lane-internal')).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
    expect(run('interfaces')).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
    expect(run('conformance')).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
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
      'guestCaller',
      'identities',
      'lineItems',
      'merchant',
      'paidTool',
      'release',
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
    const clients = ['CallerClient', 'MerchantClient', 'Quote', 'PaidCheckout', 'LanePayments', 'WebhookHandler'];
    const operations = ['startQuote', 'freeze', 'freezeQuote', 'requirePayment', 'openCheckout', 'emitCharge', 'emitSubscription', 'cancelSubscription', 'closeCheckout', 'cancelCheckout', 'updateReceipt', 'updatePricing'];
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

  it('answers each Quote call with the QuoteSnapshot and its totals, not a store event', () => {
    expectTypeOf<Awaited<ReturnType<Quote['add']>>>().toEqualTypeOf<QuoteSnapshot>();
    expectTypeOf<Awaited<ReturnType<Quote['remove']>>>().toEqualTypeOf<QuoteSnapshot>();
    expectTypeOf<Awaited<ReturnType<Quote['clear']>>>().toEqualTypeOf<QuoteSnapshot>();
    expectTypeOf<Awaited<ReturnType<Quote['items']>>>().toEqualTypeOf<QuoteSnapshot>();
    expectTypeOf<QuoteSnapshot['expectedTotalCents']>().toEqualTypeOf<number>();
    expectTypeOf<QuoteSnapshot['dueNowCents']>().toEqualTypeOf<number>();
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
    expect(urls.map((u) => new URL(u).href)).toEqual(['https://pay.getonlane.com/mcp_payments.merchant.v1.CheckoutService/GetCheckout']);
  });

  it('exports defineMandateExtension, which trims the namespace and refuses a blank one', () => {
    const parse = (raw: unknown) => raw as {tier: string};
    expect(defineMandateExtension({namespace: ' acme.loyalty/v1 ', parse}).namespace).toBe('acme.loyalty/v1');
    expect(() => defineMandateExtension({namespace: ' ', parse})).toThrow(TypeError);
  });

  it('exports the price builders and DiscountLineItem from the root, and each price class as a type only', () => {
    expect(price.fixed(500)).toBeInstanceOf(FixedPrice);
    expect(price.fixed(500)).toMatchObject({type: 'fixed', amount_cents: 500});
    expect(price.metered('per task', {unit: 'token', unitPriceCents: 2, perUnits: 1000, expectedCents: 1000, estimatedUnits: 5000})).toBeInstanceOf(VariablePrice);
    expect(price.recurring(900, 'MONTHLY', {expectedCents: 10800})).toBeInstanceOf(RecurringPrice);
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
  createLanePayments({...base, merchant: {resource: new URL('https://shop.example/mcp')}});
  // @ts-expect-error
  lane.registerTools([{name: 't'}]);
  // @ts-expect-error
  void lane.as(null).emitCharge({checkoutId: 'chk_1', lineItemId: 'p', caller: null});
  // @ts-expect-error
  void lane.as(null).quote('c').freeze({tool: 't', args: {}, context: {}});
  // @ts-expect-error
  void lane.as(null).quote('c').freeze({tool: 't', args: {}, contractHash: 'sha256:x'});
  // @ts-expect-error
  void lane.as(null).quote('c').freeze({tool: 't', args: {}, quoteId: 'other'});
  // @ts-expect-error
  void lane.as(null).freeze({quoteId: 'c'});
  // @ts-expect-error
  void lane.as(null).startQuote({quoteId: 'c'});
  const q = lane.as(null).quote('c');
  void q.freeze({tool: 't', args: {}, expiresInSeconds: 60, newCheckout: true});
  void q.freeze({price: 500, item: 'sku', quantity: 2});
  void q.freeze({lineItems: [{id: 'a', title: 'A', price: 100}], maximumTotalCents: 500});
  void q.freeze({budget: {expectedTotalCents: 500, description: 'b'}, tool: 't'});
  void q.checkout({customerId: 'cus_1'});
  void q.checkout({tool: 't', args: {}});
  // @ts-expect-error
  void q.freeze({lineItems: [{id: 'a', title: 'A', price: 100}], price: 100});
  // @ts-expect-error
  void q.freeze({lineItems: [{id: 'a', title: 'A', price: 100}], item: 'sku'});
  // @ts-expect-error
  void q.freeze({budget: {expectedTotalCents: 500}, price: 100});
  // @ts-expect-error
  void q.freeze({item: 'sku'});
  // @ts-expect-error
  void q.freeze({args: {}});
  // @ts-expect-error
  void q.freeze({customerId: 'cus_1'});
  // @ts-expect-error
  void q.freeze({savePaymentMethod: 'optional'});
  // @ts-expect-error
  void q.checkout({paymentMethod: {cardId: 'card_1'}});
  // @ts-expect-error
  void q.checkout({savedCards: []});
  // @ts-expect-error
  void q.startQuote({});
  // @ts-expect-error
  void lane.as(null).checkout('chk_1');
  // @ts-expect-error
  void lane.as(null).quote('c').setQuoteId('d');
  // @ts-expect-error
  void lane.as(null).quote('c').setCheckoutId('chk_1');
  // @ts-expect-error
  void lane.as(null).quote('c').start();
  // @ts-expect-error
  createLanePayments({...base, resolveQuote: () => 'c'});
  // @ts-expect-error
  void lane.tool({name: 't'}, (_args, ctx) => ctx.emitLineItem({id: 'x', price: 1}));
  // @ts-expect-error
  void lane.tool({name: 't'}, (_args, ctx) => ctx.setQuoteId('x'));
  // @ts-expect-error
  void lane.paidTool({name: 't', price: 1}, (_args, paid) => paid.setCheckoutId('chk_1'));
  // @ts-expect-error
  void lane.asMerchant().close({checkoutId: 'chk_1', orderId: 'o', asMerchant: true});
  // @ts-expect-error
  void lane.asMerchant().freeze;
}
