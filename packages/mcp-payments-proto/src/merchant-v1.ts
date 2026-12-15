/**
 * @file Generated `mcp_payments.merchant.v1` protobuf schemas, enums, message types, and service descriptors: the
 * services that the SDK calls on the merchant host.
 */

import {
  BillingService,
  CheckoutService,
  DisputeService,
  IdentityService,
  LineItemService,
  MandateSigningService,
  QuoteService,
} from './gen/mcp_payments/merchant/v1/merchant_pb.js';

export * from './gen/mcp_payments/merchant/v1/billing_pb.js';
export * from './gen/mcp_payments/merchant/v1/checkout_pb.js';
export * from './gen/mcp_payments/merchant/v1/dispute_pb.js';
export * from './gen/mcp_payments/merchant/v1/identity_pb.js';
export * from './gen/mcp_payments/merchant/v1/line_item_pb.js';
export * from './gen/mcp_payments/merchant/v1/mandate_signing_pb.js';
export * from './gen/mcp_payments/merchant/v1/merchant_pb.js';
export * from './gen/mcp_payments/merchant/v1/quote_pb.js';

/** The seven merchant services of `proto/mcp_payments/merchant/v1/merchant.proto`. */
export const MERCHANT_SERVICES = Object.freeze({
  quote: QuoteService,
  lineItem: LineItemService,
  checkout: CheckoutService,
  billing: BillingService,
  identity: IdentityService,
  dispute: DisputeService,
  mandateSigning: MandateSigningService,
});
