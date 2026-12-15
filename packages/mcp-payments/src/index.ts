/**
 * @file The public entry point of `@getonlane/mcp-payments`, the `.` export of `package.json`.
 * Exposes only the merchant SDK surface: `createLanePayments`, line price classes and `price` builders, line
 * item/proof/buyer helpers, error classes, provider/signing configuration, event-driven webhook handling and
 * verification, and the portable TypeScript types needed by callers.
 */

export {
  createLanePayments,
  type LanePayments,
  type LanePaymentsConfig,
} from './client/create-lane-payments.js';
export {type MerchantConfig} from './client/merchant.js';
export {
  type CallerClient,
  type MerchantClient,
} from './client/clients.js';
export {type ReauthorizationRequiredResult} from './client/base.js';
export {type Ap2Capability} from './client/discovery.js';
export {
  type BillingRecordedResult,
  type ChargeRecordedResult,
  type EmitChargeOptions,
  type EmitChargeResult,
} from './client/charges.js';
export {
  type PricingUpdatedResult,
  type UpdatePricingOptions,
  type UpdatePricingResult,
} from './client/pricing.js';
export {
  type PaidToolCall,
  type PaidToolDefinition,
  type PaidToolHandler,
} from './client/paid-tool.js';
export {
  type ToolCall,
  type ToolCancelOptions,
  type ToolCancelSubscriptionOptions,
  type ToolChargeOptions,
  type ToolCloseOptions,
  type ToolDefinition,
  type ToolHandler,
  type ToolLineItemInput,
  type ToolPricingOptions,
  type ToolReceiptInput,
  type ToolReverseOptions,
  type ToolStartBillingSessionOptions,
} from './client/tool.js';
export {
  PaymentNotAdmitted,
  type BillingSession,
  type BillingSessionRef,
  type BillingSessionSelector,
  type BillingSessionStatus,
  type BillingSessionStatusState,
  type BillingSessionTarget,
  type ChargeStepOptions,
  type ChargeStepResult,
  type ChargeStepSpec,
  type PaidCheckout,
  type ResolveBillingSession,
  type StartBillingSessionResult,
} from './client/session-cart.js';
export {
  type CancelCheckoutOptions,
  type CancelCheckoutResult,
  type CloseCheckoutOptions,
  type CloseCheckoutResult,
  type ReverseCheckoutOptions,
  type ReverseCheckoutResult,
  type UpdateReceiptInput,
  type UpdateReceiptResult,
} from './client/settlement.js';
export {ReversalStatus} from './lib/proto.js';
export {
  type CancelSubscriptionOptions,
  type CancelSubscriptionResult,
  type SubscriptionRecordedResult,
} from './client/subscriptions.js';
export {type LaneWebhooks} from './client/webhooks.js';
export {
  DiscountPrice,
  FixedPrice,
  RecurringPrice,
  VariablePrice,
  price,
  type LineItem,
  type LineItemPrice,
  type RecurringPriceOptions,
  type VariablePriceOptions,
  type VariableRateOptions,
  type VariableUnitRate,
} from './catalog/prices.js';
export {type BillingSessionSnapshot, type VariablePriceAdjustment} from './catalog/cart.js';
export {
  DiscountLineItem,
  defineLineItem,
  type DiscountLineItemInput,
  type LaneLineItems,
  type LineItemDefinition,
  type LineItemDefinitionInput,
  type LineItemInput,
  type LineItemSyncResult,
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
export {type StartBillingSessionOptions} from './checkout/handoff.js';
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
export type {McpToolResult, ToolReturn} from './lib/common.js';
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
export {WEBHOOK_EVENT_TYPES, type WebhookEventType} from './definitions.js';
export type {
  DisputeEvidenceRequestedEvent,
  HoldReauthorizationRequestedEvent,
  MandateApprovedEvent,
  MandateCancelledEvent,
  MandateDeclinedEvent,
  MandateExpiredEvent,
  MandateReauthorizedEvent,
  OtlpExportLogsServiceRequest,
  SettlementFailedEvent,
  SettlementSucceededEvent,
  SubscriptionCancelledEvent,
  SubscriptionPausedEvent,
  SubscriptionResumedEvent,
  TelemetryEvent,
  TelemetryEventsEvent,
  TelemetryOtlpLogsEvent,
  WebhookEvent,
  WebhookEventMap,
} from './webhooks/events.js';
export {createWebhookHandler, type WebhookHandler} from './webhooks/handler.js';
export {
  verifyWebhook,
  type DisputeWebhookAnswer,
  type OtlpLogsCallback,
  type SettlementWebhookAnswer,
  type VerifiedWebhook,
  type WebhookAnswer,
  type WebhookCallback,
  type WebhookDelivery,
  type WebhookEventKey,
  type WebhookHandlers,
  type WebhookHeaders,
  type WebhookRequest,
  type WebhookReversalReceipt,
  type WebhooksConfig,
} from './webhooks/verify-webhook.js';
