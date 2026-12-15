/**
 * @file The public entry point of `@getonlane/mcp-payments`, the `.` export of `package.json`.
 * Exposes only the merchant SDK surface: `createLanePayments`, the `price` builders, line
 * item/proof/buyer helpers, error classes, event-driven webhook handling and verification, and the portable TypeScript
 * types needed by callers. AP2 mandates live in `./ap2`, signing keys in `./signing`, and providers in `./providers`.
 */

export {
  createLanePayments,
  type LanePayments,
  type LanePaymentsConfig,
} from './client/create-lane-payments.js';
export {
  type CallerClient,
  type MerchantClient,
} from './client/clients.js';
export {type ReauthorizationRequiredResult} from './client/base.js';
export type {WalletOption} from './checkout/handoff.js';
export {type Ap2Capability} from './client/discovery.js';
export {
  type BillingRecordedResult,
  type ChargeRecordedResult,
  type EmitChargeOptions,
  type EmitChargeResult,
  type UpdateChargeReceiptInput,
  type UpdateChargeReceiptResult,
} from './client/charges.js';
export {
  type PricingUpdatedResult,
  type UpdatePricingOptions,
} from './client/pricing.js';
export {
  type PaidToolCall,
  type PaidToolDefinition,
  type PaidToolHandler,
} from './client/paid-tool.js';
export {
  type VariableBudget,
  type VariableCharge,
  type VariablePaidToolCall,
  type VariablePaidToolDefinition,
  type VariablePaidToolHandler,
} from './client/variable-paid-tool.js';
export {
  type ToolCall,
  type ToolCancelOptions,
  type ToolCancelSubscriptionOptions,
  type ToolChargeOptions,
  type ToolCloseOptions,
  type ToolDefinition,
  type ToolHandler,
  type ToolPricingOptions,
  type ToolReceiptInput,
  type ToolReverseOptions,
} from './client/tool.js';
export {
  PaymentNotAdmitted,
  type ChargeStepOptions,
  type ChargeStepResult,
  type ChargeStepSpec,
  type PaidCheckout,
  type Quote,
  type QuoteRef,
  type QuoteStatus,
  type QuoteStatusState,
  type QuoteTarget,
} from './client/quote.js';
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
export type {ReversalStatus} from './lib/proto.js';
export {
  type CancelSubscriptionOptions,
  type CancelSubscriptionResult,
  type SubscriptionRecordedResult,
} from './client/subscriptions.js';
export {type LaneWebhooks} from './client/webhooks.js';
export {
  price,
  type DiscountPrice,
  type FixedPrice,
  type RecurringPrice,
  type VariablePrice,
  type LineItem,
  type LineItemPrice,
  type MeteredPrice,
  type MeteredPriceOptions,
  type OpenAmount,
  type OpenPrice,
  type RecurringPriceOptions,
  type VariablePriceOptions,
  type VariableUnitRate,
} from './line-items/prices.js';
export {type QuoteSnapshot, type VariablePriceAdjustment} from './line-items/quote.js';
export {
  DiscountLineItem,
  defineLineItem,
  type DiscountLineItemInput,
  type LaneLineItems,
  type LineItemDefinition,
  type LineItemDefinitionInput,
  type LineItemInput,
  type LineItemSyncResult,
} from './line-items/line-items.js';
export {LanePaymentsError, type LanePaymentsErrorCode} from './transport/connect.js';
export {
  type AuthorizationSummary,
  type Checkout,
} from './checkout/checkout.js';
export {
  computeProofHash,
  type ProofEvidence,
  type SubmitDisputeEvidenceResult,
} from './checkout/delivery.js';
export {type BudgetOnly, type CheckoutOptions, type FreezeOptions, type FrozenQuote} from './checkout/handoff.js';
export {extractBuyerId} from './checkout/buyer-id.js';
export {
  type BuyerHistoryResult,
  type BuyerIdentity,
  type CallerIdentity,
  type LaneIdentities,
  type ResolveCaller,
} from './checkout/identities.js';
export type {BuyerInfo} from './lib/buyer-fields.js';
export type {McpToolResult, ToolReturn} from './lib/common.js';
export type {Instant} from './lib/instant.js';
export type {JsonExtensions, JsonValue} from './lib/json.js';
export type {ChargeUsage, ChargeUsageInput} from './mandates/receipts.js';
export {WEBHOOK_EVENT_TYPES, type WebhookEventType} from './definitions.js';
export type {
  DisputeEvidenceRequestedEvent,
  HoldReauthorizationRequestedEvent,
  MandateApprovedEvent,
  MandateCancelledEvent,
  MandateDeclinedEvent,
  MandateExpiredEvent,
  MandateReauthorizedEvent,
  MandateRevokedEvent,
  SettlementFailedEvent,
  SettlementSucceededEvent,
  SubscriptionCancelledEvent,
  SubscriptionPausedEvent,
  SubscriptionResumedEvent,
  WebhookEvent,
  WebhookEventMap,
} from './webhooks/events.js';
export {createWebhookHandler, type WebhookHandler} from './webhooks/handler.js';
export {
  verifyWebhook,
  type DisputeWebhookAnswer,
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
