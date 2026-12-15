/**
 * @file Generated `mcp_payments.wallet.v1` protobuf schemas and the `CheckoutService` descriptor: the calls that a
 * wallet makes to the processor at the `checkout_url` of one checkout, and the payload of the
 * `checkout.reauthorization_requested` webhook.
 */

import {CheckoutService} from './gen/mcp_payments/wallet/v1/checkout_pb.js';

export * from './gen/mcp_payments/wallet/v1/checkout_pb.js';

/** The wallet service of `proto/mcp_payments/wallet/v1/checkout.proto`. */
export const WALLET_SERVICES = Object.freeze({
  checkout: CheckoutService,
});
