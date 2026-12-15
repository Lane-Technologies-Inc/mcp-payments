/**
 * @file Generated `mcp_payments.processor.v1` protobuf schemas, enums, message types, and service descriptors: what a
 * payment processor serves to the merchant tier, and the processor view of a checkout that the merchant tier answers.
 */

import {BillingService, CheckoutService, DisputeService} from './gen/mcp_payments/processor/v1/payment_processor_pb.js';

export * from './gen/mcp_payments/processor/v1/checkout_pb.js';
export * from './gen/mcp_payments/processor/v1/dispute_pb.js';
export * from './gen/mcp_payments/processor/v1/payment_processor_pb.js';

/** The three mandate-only payment processor services of `proto/mcp_payments/processor/v1/payment_processor.proto`. */
export const PROCESSOR_SERVICES = Object.freeze({
  checkout: CheckoutService,
  billing: BillingService,
  dispute: DisputeService,
});
