/**
 * @file The `@getonlane/mcp-payments/ap2` entry point: the AP2 mandate base class, mandate extensions, the mandate and
 * receipt types, and `verifyChargeReceiptJws`. The mandate-reading operations stay methods of their clients and take
 * these types: `lane.asMerchant().mandates(checkoutId)`, `lane.asMerchant().mandateGraph(checkoutId)` and
 * `lane.signMandate(mandate)`.
 */

export {
  AP2Mandate,
  defineMandateExtension,
  type AP2MandateBaseInit,
  type MandateExtensionDefinition,
  type PersistedMandateRecord,
  type VerifiedMandateRecord,
} from './mandates/mandate.js';
export type {CartMandate} from './mandates/cart-mandate.js';
export type {OpenPaymentMandate} from './mandates/open-payment-mandate.js';
export {
  verifyChargeReceiptJws,
  type ChargeReceipt,
  type DeliveryAttestationMandate,
  type MandateGraph,
  type OrderConfirmationMandate,
  type OrderLineTotal,
  type PaymentReceiptAmount,
  type PaymentReceiptMandate,
} from './mandates/receipts.js';
