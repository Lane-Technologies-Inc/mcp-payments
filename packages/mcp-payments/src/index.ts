/**
 * @file The public entry point of `@getonlane/mcp-payments`, the `.` export of `package.json`.
 * Exposes only the merchant SDK surface: `createLanePayments`, line price classes, product/proof/buyer helpers,
 * error classes, provider/signing configuration, webhook verification, and the portable TypeScript types needed by
 * callers.
 */

export {createLanePayments, type LanePayments} from './client/create-lane-payments.js';
export {
  type LanePaymentsConfig,
  type MerchantConfig,
  type ResolveCart,
} from './client/merchant.js';
export {
  type CallerClient,
  type MerchantClient,
} from './client/clients.js';
export {type Ap2Capability} from './client/discovery.js';
export {type EmitChargeOptions, type EmitChargeResult} from './client/charges.js';
export {
  type CheckoutPricingUpdatedResult,
  type UpdateCheckoutPricingOptions,
  type UpdateCheckoutPricingResult,
} from './client/pricing.js';
export {
  PaymentNotAdmitted,
  type PaidToolCall,
  type PaidToolCloseOptions,
  type PaidToolDefinition,
  type PaidToolHandler,
  type PaidToolPricingOptions,
} from './client/paid-tool.js';
export {
  type ToolCall,
  type ToolChargeOptions,
  type ToolDefinition,
  type ToolHandler,
  type ToolProductInput,
} from './client/tool.js';
export {type PaidCheckout, type RequirePaymentResult} from './client/require-payment.js';
export {
  type CartSelector,
  type CartStatus,
  type CartStatusState,
  type SessionCart,
} from './client/session-cart.js';
export {
  type CancelCheckoutResult,
  type CloseCheckoutResult,
  type ReverseCheckoutOptions,
  type ReverseCheckoutResult,
  type UpdateCheckoutReceiptResult,
} from './client/settlement.js';
export {ReversalStatus} from './lib/proto.js';
export {
  type CancelSubscriptionResult,
  type EmitSubscriptionResult,
} from './client/subscriptions.js';
export {
  DiscountPrice,
  FixedPrice,
  RecurringPrice,
  VariablePrice,
  type LineItem,
  type LineItemPrice,
  type VariableUnitRate,
} from './catalog/prices.js';
export {type Cart, type VariablePriceAdjustment} from './catalog/cart.js';
export {
  DiscountProduct,
  defineProduct,
  type CatalogSyncResult,
  type DiscountProductInput,
  type LaneProducts,
  type LineItemInput,
  type Product,
  type ProductInput,
} from './catalog/products.js';
export {type RequestHeaderContext, type RequestHeaders} from './transport/auth.js';
export {LaneManagedApiError} from './transport/connect.js';
export {defineProvider, LANE_PROCESSOR, LANE_WALLET, type Provider} from './transport/providers.js';
export {
  type AuthorizationSummary,
  type Checkout,
} from './checkout/checkout.js';
export {
  computeProofHash,
  type ProofEvidence,
  type SubmitDisputeEvidenceResult,
} from './checkout/delivery.js';
export {type RequirePaymentOptions} from './checkout/handoff.js';
export {extractBuyerId} from './checkout/buyer-id.js';
export {
  type BuyerHistoryResult,
  type BuyerIdentity,
  type CallerIdentity,
  type LaneIdentities,
  type ResolveCaller,
} from './checkout/identities.js';
export type {SavedCard} from './checkout/payment-methods.js';
export type {SignerConfig} from './signer/signers.js';
export {
  Ap2CryptoError,
  exportPublicJwks,
  generateLaneKeyPair,
  type LaneCryptoKey,
  type LaneKeyPair,
} from './lib/crypto.js';
export type {BuyerInfo} from './lib/buyer-fields.js';
export type {McpToolResult} from './lib/common.js';
export type {Instant} from './lib/instant.js';
export type {JsonExtensions, JsonValue} from './lib/json.js';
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
  type ChargeUsage,
  type ChargeUsageInput,
  type DeliveryAttestationMandate,
  type MandateGraph,
  type OrderConfirmationMandate,
  type OrderLineTotal,
  type PaymentReceiptAmount,
  type PaymentReceiptMandate,
} from './mandates/receipts.js';
export type {
  SettlementFailedEvent,
  SettlementSucceededEvent,
  WebhookEvent,
} from './webhooks/events.js';
export {
  verifyWebhook,
  type SettlementWebhookAnswer,
  type VerifiedWebhook,
  type WebhookAnswer,
  type WebhookReversalReceipt,
  type WebhooksConfig,
} from './webhooks/verify-webhook.js';
