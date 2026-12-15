/**
 * @file The 11 focused services of the three tiers: the merchant services of `mcp_payments.merchant.v1`, the payment
 * processor services of `mcp_payments.processor.v1`, the wallet `CheckoutService` of `mcp_payments.wallet.v1`, their
 * `<Service>Handlers` types, and the
 * proto enums and schemas that third-party Connect implementers need to construct typed responses without running
 * `buf generate`.
 */

import {MethodOptions_IdempotencyLevel as IdempotencyLevel} from '@bufbuild/protobuf/wkt';
import type {ServiceImpl} from '@connectrpc/connect';
import {
  BuyerField,
  MandateKind,
  RecurrenceFrequency,
  RefusalCode,
  RefusalSchema,
  SigningRequiredSchema,
} from '@getonlane/mcp-payments-proto/common/v1';
import {
  ApprovalRequiredSchema,
  BillingService,
  BuyerCheckoutStatus,
  BuyerIdentitiesSort,
  ChargeReceiptSchema,
  ChargeRecordedSchema,
  CheckoutCancelledSchema,
  CheckoutClosedSchema,
  CheckoutSchema,
  CheckoutService,
  CheckoutState,
  CloseStatus,
  DisputeService,
  FrozenQuoteSchema,
  IdentityHistorySchema,
  IdentityRecordSchema,
  IdentityService,
  LineItemRecordSchema,
  LineItemService,
  LineItemSyncMode,
  LineItemSyncResultSchema,
  MandateGraphSchema,
  MandateListSchema,
  MandateSignedSchema,
  MandateSigningService,
  PaymentAuthorizedSchema,
  QuoteSchema,
  QuoteService,
  ReauthorizationRequiredSchema,
  ReceiptUpdatedSchema,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {
  AttributionStatus,
  AuthorizationSummarySchema,
  BillingService as ProcessorBillingService,
  ChargeRecordedSchema as ProcessorChargeRecordedSchema,
  CheckoutService as ProcessorCheckoutService,
  CheckoutSessionSchema,
  CheckoutSessionStatus,
  DisputeEvidenceReceiptSchema,
  DisputeEvidenceStatus,
  DisputeFileContentType,
  DisputeService as ProcessorDisputeService,
  PaymentMethodRail,
  ReauthorizationRequiredSchema as ProcessorReauthorizationRequiredSchema,
  SessionSubscriptionSchema,
  SubscriptionRecordedSchema as ProcessorSubscriptionRecordedSchema,
  SubscriptionStatus,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  CheckoutService as WalletCheckoutService,
  CheckoutStatus as WalletCheckoutStatus,
  ReauthorizationRequestedEventSchema,
} from '@getonlane/mcp-payments-proto/wallet/v1';

export {
  ApprovalRequiredSchema,
  AttributionStatus,
  AuthorizationSummarySchema,
  BillingService,
  BuyerCheckoutStatus,
  BuyerField,
  BuyerIdentitiesSort,
  ChargeReceiptSchema,
  ChargeRecordedSchema,
  CheckoutCancelledSchema,
  CheckoutClosedSchema,
  CheckoutSchema,
  CheckoutService,
  CheckoutSessionSchema,
  CheckoutSessionStatus,
  CheckoutState,
  CloseStatus,
  DisputeEvidenceReceiptSchema,
  DisputeEvidenceStatus,
  DisputeFileContentType,
  DisputeService,
  FrozenQuoteSchema,
  IdentityHistorySchema,
  IdentityRecordSchema,
  IdentityService,
  LineItemRecordSchema,
  LineItemService,
  LineItemSyncMode,
  LineItemSyncResultSchema,
  MandateGraphSchema,
  MandateKind,
  MandateListSchema,
  MandateSignedSchema,
  MandateSigningService,
  PaymentAuthorizedSchema,
  PaymentMethodRail,
  ProcessorBillingService,
  ProcessorChargeRecordedSchema,
  ProcessorCheckoutService,
  ProcessorDisputeService,
  ProcessorReauthorizationRequiredSchema,
  ProcessorSubscriptionRecordedSchema,
  QuoteSchema,
  QuoteService,
  ReauthorizationRequiredSchema,
  ReceiptUpdatedSchema,
  RecurrenceFrequency,
  RefusalCode,
  RefusalSchema,
  SessionSubscriptionSchema,
  SigningRequiredSchema,
  ReauthorizationRequestedEventSchema,
  SubscriptionStatus,
  WalletCheckoutService,
  WalletCheckoutStatus,
};

/** The merchant services of `proto/mcp_payments/merchant/v1/merchant.proto`. */
export const MERCHANT_SERVICES = {
  quote: QuoteService,
  lineItem: LineItemService,
  checkout: CheckoutService,
  billing: BillingService,
  identity: IdentityService,
  dispute: DisputeService,
  mandateSigning: MandateSigningService,
} as const;

/** The mandate-only payment processor services of `proto/mcp_payments/processor/v1/payment_processor.proto`. */
export const PAYMENT_PROCESSOR_SERVICES = {
  processorCheckout: ProcessorCheckoutService,
  processorBilling: ProcessorBillingService,
  processorDispute: ProcessorDisputeService,
} as const;

/**
 * The wallet service of `proto/mcp_payments/wallet/v1/checkout.proto`. A processor serves it at the `checkout_url` of
 * each checkout, not at its base URL, so `SERVICES` leaves it out.
 */
export const WALLET_SERVICES = {
  walletCheckout: WalletCheckoutService,
} as const;

/** The 10 services of the merchant and processor tiers at the base URL of a processor, keyed as on `ProcessorClients`. */
export const SERVICES = {
  ...MERCHANT_SERVICES,
  ...PAYMENT_PROCESSOR_SERVICES,
} as const;

/** Merchant-domain RPC handlers for `QuoteService` (`merchant.proto`). */
export type QuoteServiceHandlers = ServiceImpl<typeof QuoteService>;
/** Merchant-domain RPC handlers for `LineItemService` (`merchant.proto`). */
export type LineItemServiceHandlers = ServiceImpl<typeof LineItemService>;
/** Merchant-domain RPC handlers for `CheckoutService` (`merchant.proto`). */
export type CheckoutServiceHandlers = ServiceImpl<typeof CheckoutService>;
/** Merchant-domain RPC handlers for `BillingService` (`merchant.proto`). */
export type BillingServiceHandlers = ServiceImpl<typeof BillingService>;
/** Merchant-domain RPC handlers for `IdentityService` (`merchant.proto`). */
export type IdentityServiceHandlers = ServiceImpl<typeof IdentityService>;
/** Merchant-domain RPC handlers for `DisputeService` (`merchant.proto`). */
export type DisputeServiceHandlers = ServiceImpl<typeof DisputeService>;
/** Merchant-domain RPC handlers for `MandateSigningService` (`merchant.proto`). */
export type MandateSigningServiceHandlers = ServiceImpl<typeof MandateSigningService>;

/** Payment-processor RPC handlers for the processor `CheckoutService` (`payment_processor.proto`). */
export type ProcessorCheckoutServiceHandlers = ServiceImpl<typeof ProcessorCheckoutService>;
/** Payment-processor RPC handlers for the processor `BillingService` (`payment_processor.proto`). */
export type ProcessorBillingServiceHandlers = ServiceImpl<typeof ProcessorBillingService>;
/** Payment-processor RPC handlers for the processor `DisputeService` (`payment_processor.proto`). */
export type ProcessorDisputeServiceHandlers = ServiceImpl<typeof ProcessorDisputeService>;

/** Wallet-domain RPC handlers for the wallet `CheckoutService` (`proto/mcp_payments/wallet/v1/checkout.proto`). */
export type WalletCheckoutServiceHandlers = ServiceImpl<typeof WalletCheckoutService>;

/** The two protobuf service domains at the base URL of a processor: the merchant tier and the payment processor tier. */
export type ServiceDomain = 'merchant' | 'payment_processor';

/** Idempotency level declared on an RPC method in the source `.proto` file. */
export type ServiceMethodIdempotency = 'unspecified' | 'no_side_effects' | 'idempotent';

/** Metadata for one generated RPC method of a service. */
export type ServiceMethodDefinition = {
  readonly name: string;
  readonly localName: string;
  readonly path: string;
  readonly inputType: string;
  readonly outputType: string;
  readonly idempotency: ServiceMethodIdempotency;
};

/**
 * Inspectable definition of one service linking its Connect `DescService` descriptor back to the exact `.proto` source
 * file and generated module in `@getonlane/mcp-payments-proto`.
 */
export type ServiceDefinition = {
  readonly key: keyof typeof SERVICES;
  readonly name: string;
  readonly typeName: string;
  readonly domain: ServiceDomain;
  readonly protoFile: string;
  readonly protoPackage: string;
  readonly generatedModule: string;
  readonly service: (typeof SERVICES)[keyof typeof SERVICES];
  readonly methods: readonly ServiceMethodDefinition[];
};

/** Code generation recipe that produces the Connect service descriptors from `.proto` definitions. */
export const SERVICE_CODEGEN = Object.freeze({
  packageName: '@getonlane/mcp-payments-proto',
  command: 'buf generate',
  bufConfig: 'buf.yaml',
  genConfig: 'buf.gen.yaml',
  plugin: '@bufbuild/protoc-gen-es',
  protoRoot: 'proto',
  generatedRoot: 'src/gen',
});

const idempotencyOf = (level: IdempotencyLevel): ServiceMethodIdempotency =>
  level === IdempotencyLevel.NO_SIDE_EFFECTS
    ? 'no_side_effects'
    : level === IdempotencyLevel.IDEMPOTENT
      ? 'idempotent'
      : 'unspecified';

const serviceDomainOf = (key: keyof typeof SERVICES): ServiceDomain =>
  key in MERCHANT_SERVICES ? 'merchant' : 'payment_processor';

/**
 * All 10 service definitions with their source `.proto` files, generated module paths, Connect `DescService`
 * descriptors, and full RPC method catalogs.
 */
export const SERVICE_DEFINITIONS: readonly ServiceDefinition[] = Object.freeze(
  (Object.entries(SERVICES) as Array<[keyof typeof SERVICES, (typeof SERVICES)[keyof typeof SERVICES]]>).map(
    ([key, service]) =>
      Object.freeze({
        key,
        name: service.name,
        typeName: service.typeName,
        domain: serviceDomainOf(key),
        protoFile: `proto/${service.file.name}.proto`,
        protoPackage: service.file.proto.package,
        generatedModule: `@getonlane/mcp-payments-proto/${service.file.proto.package.split('.')[1]}/v1`,
        service,
        methods: Object.freeze(
          service.methods.map((m) =>
            Object.freeze({
              name: m.name,
              localName: m.localName,
              path: `/${service.typeName}/${m.name}`,
              inputType: m.input.typeName,
              outputType: m.output.typeName,
              idempotency: idempotencyOf(m.idempotency),
            }),
          ),
        ),
      }),
  ),
);
