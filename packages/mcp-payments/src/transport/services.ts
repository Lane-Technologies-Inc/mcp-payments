/**
 * @file The services of the merchant, processor and wallet tiers with their definitions, and the proto enums and
 * schemas that the conformance suites use.
 */

import {MethodOptions_IdempotencyLevel as IdempotencyLevel} from '@bufbuild/protobuf/wkt';
import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BillingService,
  CheckoutService,
  DisputeService,
  IdentityService,
  LineItemService,
  MandateSigningService,
  QuoteService,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {
  BillingService as ProcessorBillingService,
  CheckoutService as ProcessorCheckoutService,
  CheckoutSessionStatus,
  DisputeService as ProcessorDisputeService,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  CheckoutService as WalletCheckoutService,
  CheckoutStatus as WalletCheckoutStatus,
  ReauthorizationRequestedEventSchema,
} from '@getonlane/mcp-payments-proto/wallet/v1';

export {
  CheckoutSessionStatus,
  RefusalCode,
  ReauthorizationRequestedEventSchema,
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

/** The payment processor services of `proto/mcp_payments/processor/v1/payment_processor.proto`. */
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

/** The merchant and processor services at the base URL of a processor, keyed as on `ProcessorClients`. */
export const SERVICES = {
  ...MERCHANT_SERVICES,
  ...PAYMENT_PROCESSOR_SERVICES,
} as const;

/** The tier of a service at the base URL of a processor. */
export type ServiceDomain = 'merchant' | 'payment_processor';

/** The idempotency level that the `.proto` file declares on a method. */
type ServiceMethodIdempotency = 'unspecified' | 'no_side_effects' | 'idempotent';

/** One RPC method of a service. */
type ServiceMethodDefinition = {
  readonly name: string;
  readonly localName: string;
  readonly path: string;
  readonly inputType: string;
  readonly outputType: string;
  readonly idempotency: ServiceMethodIdempotency;
};

/**
 * One service, with its Connect descriptor and the `.proto` file and generated module in
 * `@getonlane/mcp-payments-proto` that it comes from.
 */
type ServiceDefinition = {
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

/** How `buf` generates the service descriptors from the `.proto` files. */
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

/** The definition of each service in `SERVICES`. */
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
