/**
 * @file The quote surface of the SDK: quotes, paid tools and agent answers on the quote ledger.
 */

export {
  agentResult,
  createLanePayments,
  type AgentAnswer,
  type CallerQuotes,
  type CancelledSubscription,
  type Charged,
  type DeliverOptions,
  type Ended,
  type FixedPrice,
  type LanePayments,
  type LaneQuotesConfig,
  type MeteredPrice,
  type Paid,
  type PaidLine,
  type PaidToolDefinition,
  type PaidToolLine,
  type PaidToolPrice,
  type QuoteHandle,
  type QuoteItem,
  type QuoteLine,
  type QuoteSnapshot,
  type QuoteStatus,
  type Receipt,
  type RecurringPrice,
  type Refusal,
  type Started,
  type ToolPrice,
  type VariablePrice,
} from './client/quotes.js';
export {computeProofHash} from './checkout/delivery.js';
export type {CallerIdentity} from './checkout/identities.js';
export type {McpToolResult} from './lib/common.js';
