/**
 * @file The 13 focused services of `mcp_payments.processor.v1` grouped across three domain files (`merchant.proto`,
 * `payment_processor.proto`, `wallet.proto`), their `<Service>Handlers` types, and the proto enums and schemas that
 * third-party Connect implementers need to construct typed responses without running `buf generate`.
 */

import {MethodOptions_IdempotencyLevel as IdempotencyLevel} from '@bufbuild/protobuf/wkt';
import type {ServiceImpl} from '@connectrpc/connect';
import {
  BuyerField,
  MandateKind,
  RecurrenceFrequency,
  RefusalCode,
  RefusalSchema,
  SavedCardSchema,
  SigningRequiredSchema,
} from '@getonlane/mcp-payments-proto/common/v1';
import {
  AuthorizationSummarySchema,
  ChargeRecordedSchema,
  ReauthorizationRequiredSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {CartSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {LineItemRecordSchema, LineItemSyncMode, LineItemSyncResultSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  ChargeReceiptSchema,
  CheckoutCancelledSchema,
  CheckoutClosedSchema,
  CheckoutSchema,
  CheckoutSessionSchema,
  CheckoutSessionStatus,
  CheckoutState,
  CloseStatus,
  MandateGraphSchema,
  MandateListSchema,
  PaymentAuthorizedSchema,
  PaymentMethodRail,
  PaymentRequiredSchema,
  ReceiptUpdatedSchema,
  SavePaymentMethodMode,
  SessionSubscriptionSchema,
  SubscriptionStatus,
  VaultedCardChargeMode,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  AttributionStatus,
  DisputeEvidenceReceiptSchema,
  DisputeEvidenceStatus,
  DisputeFileContentType,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  BuyerCheckoutStatus,
  BuyerIdentitiesSort,
  IdentityHistorySchema,
  IdentityRecordSchema,
  VaultedPaymentMethodSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {MandateSignedSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  BillingService,
  CartService,
  CheckoutService,
  DisputeService,
  IdentityService,
  LineItemService,
  MandateSigningService,
  PaymentMethodService,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {PaymentMethodListSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  BuyerVaultService,
  ProcessorBillingService,
  ProcessorChargeRecordedSchema,
  ProcessorDisputeService,
  ProcessorReauthorizationRequiredSchema,
  ProcessorSessionService,
  ProcessorSubscriptionRecordedSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  ApprovalCheckoutSchema,
  CheckoutDeclinedSchema,
  PaymentMandateAcceptedSchema,
  WalletService,
} from '@getonlane/mcp-payments-proto/processor/v1';

export {
  ApprovalCheckoutSchema,
  AttributionStatus,
  AuthorizationSummarySchema,
  BillingService,
  BuyerCheckoutStatus,
  BuyerField,
  BuyerIdentitiesSort,
  BuyerVaultService,
  CartSchema,
  CartService,
  ChargeReceiptSchema,
  ChargeRecordedSchema,
  CheckoutCancelledSchema,
  CheckoutClosedSchema,
  CheckoutDeclinedSchema,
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
  PaymentMandateAcceptedSchema,
  PaymentMethodListSchema,
  PaymentMethodRail,
  PaymentMethodService,
  PaymentRequiredSchema,
  ProcessorBillingService,
  ProcessorChargeRecordedSchema,
  ProcessorDisputeService,
  ProcessorReauthorizationRequiredSchema,
  ProcessorSessionService,
  ProcessorSubscriptionRecordedSchema,
  ReauthorizationRequiredSchema,
  ReceiptUpdatedSchema,
  RecurrenceFrequency,
  RefusalCode,
  RefusalSchema,
  SavePaymentMethodMode,
  SavedCardSchema,
  SessionSubscriptionSchema,
  SigningRequiredSchema,
  SubscriptionStatus,
  VaultedCardChargeMode,
  VaultedPaymentMethodSchema,
  WalletService,
};

/** Merchant-domain services defined in `merchant.proto`. */
export const MERCHANT_SERVICES = {
  cart: CartService,
  lineItem: LineItemService,
  checkout: CheckoutService,
  billing: BillingService,
  identity: IdentityService,
  paymentMethod: PaymentMethodService,
  dispute: DisputeService,
  mandateSigning: MandateSigningService,
} as const;

/** Mandate-only payment processor services defined in `payment_processor.proto`. */
export const PAYMENT_PROCESSOR_SERVICES = {
  processorSession: ProcessorSessionService,
  processorBilling: ProcessorBillingService,
  buyerVault: BuyerVaultService,
  processorDispute: ProcessorDisputeService,
} as const;

/** Wallet-domain services defined in `wallet.proto`. */
export const WALLET_SERVICES = {
  wallet: WalletService,
} as const;

/** All 13 focused services of `mcp_payments.processor.v1`, keyed as on `ProcessorClients`. */
export const PROCESSOR_SERVICES = {
  ...MERCHANT_SERVICES,
  ...PAYMENT_PROCESSOR_SERVICES,
  ...WALLET_SERVICES,
} as const;

/** Merchant-domain RPC handlers for `CartService` (`merchant.proto`). */
export type CartServiceHandlers = ServiceImpl<typeof CartService>;
/** Merchant-domain RPC handlers for `LineItemService` (`merchant.proto`). */
export type LineItemServiceHandlers = ServiceImpl<typeof LineItemService>;
/** Merchant-domain RPC handlers for `CheckoutService` (`merchant.proto`). */
export type CheckoutServiceHandlers = ServiceImpl<typeof CheckoutService>;
/** Merchant-domain RPC handlers for `BillingService` (`merchant.proto`). */
export type BillingServiceHandlers = ServiceImpl<typeof BillingService>;
/** Merchant-domain RPC handlers for `IdentityService` (`merchant.proto`). */
export type IdentityServiceHandlers = ServiceImpl<typeof IdentityService>;
/** Merchant-domain RPC handlers for `PaymentMethodService` (`merchant.proto`). */
export type PaymentMethodServiceHandlers = ServiceImpl<typeof PaymentMethodService>;
/** Merchant-domain RPC handlers for `DisputeService` (`merchant.proto`). */
export type DisputeServiceHandlers = ServiceImpl<typeof DisputeService>;
/** Merchant-domain RPC handlers for `MandateSigningService` (`merchant.proto`). */
export type MandateSigningServiceHandlers = ServiceImpl<typeof MandateSigningService>;

/** Payment-processor RPC handlers for `ProcessorSessionService` (`payment_processor.proto`). */
export type ProcessorSessionServiceHandlers = ServiceImpl<typeof ProcessorSessionService>;
/** Payment-processor RPC handlers for `ProcessorBillingService` (`payment_processor.proto`). */
export type ProcessorBillingServiceHandlers = ServiceImpl<typeof ProcessorBillingService>;
/** Payment-processor RPC handlers for `BuyerVaultService` (`payment_processor.proto`, isolated PCI/vault boundary). */
export type BuyerVaultServiceHandlers = ServiceImpl<typeof BuyerVaultService>;
/** Payment-processor RPC handlers for `ProcessorDisputeService` (`payment_processor.proto`). */
export type ProcessorDisputeServiceHandlers = ServiceImpl<typeof ProcessorDisputeService>;

/** Wallet-domain RPC handlers for `WalletService` (`wallet.proto`). */
export type WalletServiceHandlers = ServiceImpl<typeof WalletService>;

/** The three protobuf service domains of `mcp_payments.processor.v1`. */
export type ServiceDomain = 'merchant' | 'payment_processor' | 'wallet';

/** Idempotency level declared on an RPC method in the source `.proto` file. */
export type ServiceMethodIdempotency = 'unspecified' | 'no_side_effects' | 'idempotent';

/** Metadata for one generated RPC method in a `mcp_payments.processor.v1` service. */
export type ServiceMethodDefinition = {
  readonly name: string;
  readonly localName: string;
  readonly path: string;
  readonly inputType: string;
  readonly outputType: string;
  readonly idempotency: ServiceMethodIdempotency;
};

/**
 * Inspectable definition of one `mcp_payments.processor.v1` service linking its Connect `DescService` descriptor back
 * to the exact `.proto` source file and generated module in `@getonlane/mcp-payments-proto`.
 */
export type ServiceDefinition = {
  readonly key: keyof typeof PROCESSOR_SERVICES;
  readonly name: string;
  readonly typeName: string;
  readonly domain: ServiceDomain;
  readonly protoFile: string;
  readonly protoPackage: string;
  readonly generatedModule: string;
  readonly service: (typeof PROCESSOR_SERVICES)[keyof typeof PROCESSOR_SERVICES];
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

const serviceDomainOf = (key: keyof typeof PROCESSOR_SERVICES): ServiceDomain =>
  key in MERCHANT_SERVICES ? 'merchant' : key in PAYMENT_PROCESSOR_SERVICES ? 'payment_processor' : 'wallet';

/**
 * All 13 `mcp_payments.processor.v1` service definitions with their source `.proto` files, generated module paths,
 * Connect `DescService` descriptors, and full RPC method catalogs.
 */
export const SERVICE_DEFINITIONS: readonly ServiceDefinition[] = Object.freeze(
  (Object.entries(PROCESSOR_SERVICES) as Array<[keyof typeof PROCESSOR_SERVICES, (typeof PROCESSOR_SERVICES)[keyof typeof PROCESSOR_SERVICES]]>).map(
    ([key, service]) =>
      Object.freeze({
        key,
        name: service.name,
        typeName: service.typeName,
        domain: serviceDomainOf(key),
        protoFile: `proto/${service.file.name}.proto`,
        protoPackage: service.file.proto.package,
        generatedModule: '@getonlane/mcp-payments-proto/processor/v1',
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
