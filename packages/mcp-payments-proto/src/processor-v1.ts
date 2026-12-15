/**
 * @file Generated `mcp_payments.processor.v1` protobuf schemas, enums, message types, and service descriptors.
 */

import {
  BillingService,
  CartService,
  CheckoutService,
  DisputeService,
  IdentityService,
  LineItemService,
  MandateSigningService,
  PaymentMethodService,
} from './gen/mcp_payments/processor/v1/merchant_pb.js';
import {
  BuyerVaultService,
  ProcessorBillingService,
  ProcessorDisputeService,
  ProcessorSessionService,
} from './gen/mcp_payments/processor/v1/payment_processor_pb.js';
import {WalletService} from './gen/mcp_payments/processor/v1/wallet_pb.js';

export * from './gen/mcp_payments/processor/v1/billing_pb.js';
export * from './gen/mcp_payments/processor/v1/cart_pb.js';
export * from './gen/mcp_payments/processor/v1/checkout_pb.js';
export * from './gen/mcp_payments/processor/v1/dispute_pb.js';
export * from './gen/mcp_payments/processor/v1/identity_pb.js';
export * from './gen/mcp_payments/processor/v1/line_item_pb.js';
export * from './gen/mcp_payments/processor/v1/mandate_signing_pb.js';
export * from './gen/mcp_payments/processor/v1/merchant_pb.js';
export * from './gen/mcp_payments/processor/v1/payment_method_pb.js';
export * from './gen/mcp_payments/processor/v1/payment_processor_pb.js';
export * from './gen/mcp_payments/processor/v1/wallet_pb.js';

/** Merchant-domain services defined in `proto/mcp_payments/processor/v1/merchant.proto`. */
export const MERCHANT_SERVICES = Object.freeze({
  cart: CartService,
  lineItem: LineItemService,
  checkout: CheckoutService,
  billing: BillingService,
  identity: IdentityService,
  paymentMethod: PaymentMethodService,
  dispute: DisputeService,
  mandateSigning: MandateSigningService,
});

/** Mandate-only payment processor services defined in `proto/mcp_payments/processor/v1/payment_processor.proto`. */
export const PAYMENT_PROCESSOR_SERVICES = Object.freeze({
  processorSession: ProcessorSessionService,
  processorBilling: ProcessorBillingService,
  buyerVault: BuyerVaultService,
  processorDispute: ProcessorDisputeService,
});

/** Wallet-domain services defined in `proto/mcp_payments/processor/v1/wallet.proto`. */
export const WALLET_SERVICES = Object.freeze({
  wallet: WalletService,
});

/** All 13 focused services of `mcp_payments.processor.v1`. */
export const PROCESSOR_SERVICES = Object.freeze({
  ...MERCHANT_SERVICES,
  ...PAYMENT_PROCESSOR_SERVICES,
  ...WALLET_SERVICES,
});
