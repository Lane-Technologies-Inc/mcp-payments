/**
 * @file The `@getonlane/mcp-payments/ap2` entry point, for a merchant that reads, verifies or extends AP2 mandates and
 * receipts. The operations on them stay on the clients, such as `lane.asMerchant().mandateGraph(checkoutId)`.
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
