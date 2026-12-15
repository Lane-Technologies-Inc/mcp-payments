/**
 * @file The webhook events that Lane sends to a merchant, and their payload validators.
 */

import {CURRENCY, type WebhookEventType} from '../definitions.js';
import {isInstant, type Instant} from '../lib/instant.js';
import {
  cancellationSourceCodec,
  disputeSourceCodec,
  type CancellationSource,
  type DisputeSource,
} from '../lib/proto.js';

/**
 * `dispute.evidence_requested`: Lane asks the merchant to contest or accept a dispute by `respond_by`. The merchant
 * contests with the evidence that hashes to `committed_proof_hash`, or concedes. Each amount is integer cents.
 */
export type DisputeEvidenceRequestedEvent = {
  event: 'dispute.evidence_requested';
  dispute_id: string;
  checkout_id: string;
  order_id?: string;
  payment_id: string;
  payment_mandate_id: string;
  cart_hash: string;
  committed_proof_hash?: string;
  source: DisputeSource;
  reason: string;
  amount_cents: number;
  currency: typeof CURRENCY;
  respond_by: Instant;
  submit_evidence_url: string;
};

/**
 * `hold.reauthorization_requested`: a charge on a hold went over the hold limit, and Lane recorded nothing. The buyer
 * approves a larger limit at `approval_url`; then the merchant retries the charge. Each amount is integer cents.
 */
export type HoldReauthorizationRequestedEvent = {
  event: 'hold.reauthorization_requested';
  checkout_id: string;
  reauth_checkout_id: string;
  approval_url: string;
  accrued_cents: number;
  hold_limit_cents: number;
  requested_cents: number;
  suggested_hold_limit_cents: number;
};

/**
 * `mandate.approved`: the buyer signed the payment mandate, and the processor authorized the checkout and holds funds
 * up to `maximum_total_cents`. The merchant can deliver and charge the checkout. `buyer_id` is the pairwise hash, never
 * personal data.
 */
export type MandateApprovedEvent = {
  event: 'mandate.approved';
  checkout_id: string;
  quote_id: string;
  payment_mandate_id: string;
  payment_id: string;
  cart_hash: string;
  maximum_total_cents: number;
  currency: typeof CURRENCY;
  customer_id?: string;
  buyer_id?: string;
  approved_at: Instant;
};

/**
 * `mandate.declined`: the buyer declined the checkout at the approval step. The merchant delivers nothing, and the
 * checkout takes no charge.
 */
export type MandateDeclinedEvent = {
  event: 'mandate.declined';
  checkout_id: string;
  quote_id: string;
  cart_hash: string;
  declined_at: Instant;
};

/**
 * `mandate.expired`: the approval window passed with no approval, or the approved payment mandate reached its `exp`.
 * `payment_mandate_id` is present when the buyer had approved. The merchant starts a new checkout to charge again.
 */
export type MandateExpiredEvent = {
  event: 'mandate.expired';
  checkout_id: string;
  quote_id: string;
  cart_hash: string;
  payment_mandate_id?: string;
  expired_at: Instant;
};

/**
 * `mandate.cancelled`: the buyer, the merchant or Lane cancelled the mandate, also after the close. The merchant stops
 * the service and bills nothing more on the checkout: Lane refuses a later charge. `payment_mandate_id` is absent when
 * the cancel came before the approval.
 */
export type MandateCancelledEvent = {
  event: 'mandate.cancelled';
  checkout_id: string;
  quote_id: string;
  cart_hash: string;
  payment_mandate_id?: string;
  payment_id?: string;
  cancelled_by: CancellationSource;
  reason?: string;
  cancelled_at: Instant;
};

/**
 * `mandate.reauthorized`: after `hold.reauthorization_requested`, the buyer signed a replacement payment mandate with
 * the larger budget `maximum_total_cents`. The merchant retries the refused charge with the same idempotency key.
 */
export type MandateReauthorizedEvent = {
  event: 'mandate.reauthorized';
  checkout_id: string;
  quote_id: string;
  cart_hash: string;
  payment_mandate_id: string;
  supersedes_payment_mandate_id: string;
  maximum_total_cents: number;
  currency: typeof CURRENCY;
  reauthorized_at: Instant;
};

/**
 * `mandate.revoked`: the wallet that issued the live payment mandate revoked it. The processor records no further
 * charge and settles the `recorded_cents` it recorded. The merchant stops serving the checkout.
 */
export type MandateRevokedEvent = {
  event: 'mandate.revoked';
  checkout_id: string;
  quote_id: string;
  cart_hash: string;
  payment_mandate_id: string;
  recorded_cents: number;
  currency: typeof CURRENCY;
  reason?: string;
  revoked_at: Instant;
};

/**
 * `subscription.paused`: a period of the recurring line `line_item_id` passed the budget or the `exp` of the payment
 * mandate, and the processor billed nothing. The merchant stops the service after `paid_through` until
 * `subscription.resumed`.
 */
export type SubscriptionPausedEvent = {
  event: 'subscription.paused';
  checkout_id: string;
  line_item_id: string;
  payment_mandate_id: string;
  paid_through: Instant;
  paused_at: Instant;
};

/**
 * `subscription.resumed`: a replacement payment mandate resumed a paused subscription, and its due period bills at the
 * next run of the processor clock. The merchant restores the service.
 */
export type SubscriptionResumedEvent = {
  event: 'subscription.resumed';
  checkout_id: string;
  line_item_id: string;
  payment_mandate_id: string;
  paid_through: Instant;
  resumed_at: Instant;
};

/**
 * `subscription.cancelled`: the subscription of the recurring line `line_item_id` stopped, and the processor bills no
 * later period. The merchant ends the service at `paid_through`.
 */
export type SubscriptionCancelledEvent = {
  event: 'subscription.cancelled';
  checkout_id: string;
  line_item_id: string;
  payment_mandate_id: string;
  cancelled_by: CancellationSource;
  reason?: string;
  paid_through: Instant;
  cancelled_at: Instant;
};

/** `settlement.succeeded`: the processor settled a closed checkout and captured `amount_cents`. */
export type SettlementSucceededEvent = {
  event: 'settlement.succeeded';
  checkout_id: string;
  order_id: string;
  quote_id?: string;
  payment_mandate_id: string;
  payment_id: string;
  cart_hash: string;
  amount_cents: number;
  currency: typeof CURRENCY;
  customer_id?: string;
  buyer_id?: string;
  payment_receipt_jws?: string;
  settled_at: Instant;
};

/** `settlement.failed`: capture of a closed checkout failed terminally; the merchant can reverse the checkout or order. */
export type SettlementFailedEvent = {
  event: 'settlement.failed';
  checkout_id: string;
  order_id: string;
  quote_id?: string;
  payment_mandate_id: string;
  payment_id?: string;
  cart_hash: string;
  amount_cents: number;
  currency: typeof CURRENCY;
  failure_code: string;
  failure_message?: string;
  customer_id?: string;
  buyer_id?: string;
  payment_receipt_jws?: string;
  failed_at: Instant;
};

/** Any webhook event that Lane sends to a merchant. Narrow it on `event`. */
export type WebhookEvent =
  | DisputeEvidenceRequestedEvent
  | HoldReauthorizationRequestedEvent
  | MandateApprovedEvent
  | MandateDeclinedEvent
  | MandateExpiredEvent
  | MandateCancelledEvent
  | MandateReauthorizedEvent
  | MandateRevokedEvent
  | SubscriptionPausedEvent
  | SubscriptionResumedEvent
  | SubscriptionCancelledEvent
  | SettlementSucceededEvent
  | SettlementFailedEvent;

/** Map from each webhook event type name to its typed event payload. */
export type WebhookEventMap = {
  [E in WebhookEventType]: Extract<WebhookEvent, {event: E}>;
};

/** The check of one field of a webhook event: true when the value is valid. */
type Check = (v: unknown) => boolean;

const text: Check = (v) => typeof v === 'string' && v !== '';
const cents: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
const url: Check = (v) => typeof v === 'string' && URL.canParse(v);
const instant: Check = isInstant;
const hash: Check = (v) => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v);
const usd: Check = (v) => v === CURRENCY;
const cancelledBy: Check = (v) => (cancellationSourceCodec.values as readonly unknown[]).includes(v);
const optional = (check: Check): Check => (v) => v === undefined || check(v);

/** The checks of the fields of one event or message, by field name. */
type Fields = Readonly<Record<string, Check>>;

const pick = (fields: Fields, v: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(Object.keys(fields).flatMap((k) => (v[k] === undefined ? [] : [[k, v[k]]])));

const FIELDS: {readonly [E in WebhookEventType]: Fields} = {
  'dispute.evidence_requested': {
    dispute_id: text,
    checkout_id: text,
    order_id: optional(text),
    payment_id: text,
    payment_mandate_id: text,
    cart_hash: hash,
    committed_proof_hash: optional(hash),
    source: (v) => (disputeSourceCodec.values as readonly unknown[]).includes(v),
    reason: text,
    amount_cents: cents,
    currency: usd,
    respond_by: instant,
    submit_evidence_url: url,
  },
  'hold.reauthorization_requested': {
    checkout_id: text,
    reauth_checkout_id: text,
    approval_url: url,
    accrued_cents: cents,
    hold_limit_cents: cents,
    requested_cents: cents,
    suggested_hold_limit_cents: cents,
  },
  'mandate.approved': {
    checkout_id: text,
    quote_id: text,
    payment_mandate_id: text,
    payment_id: text,
    cart_hash: hash,
    maximum_total_cents: cents,
    currency: usd,
    customer_id: optional(text),
    buyer_id: optional(hash),
    approved_at: instant,
  },
  'mandate.declined': {
    checkout_id: text,
    quote_id: text,
    cart_hash: hash,
    declined_at: instant,
  },
  'mandate.expired': {
    checkout_id: text,
    quote_id: text,
    cart_hash: hash,
    payment_mandate_id: optional(text),
    expired_at: instant,
  },
  'mandate.cancelled': {
    checkout_id: text,
    quote_id: text,
    cart_hash: hash,
    payment_mandate_id: optional(text),
    payment_id: optional(text),
    cancelled_by: cancelledBy,
    reason: optional(text),
    cancelled_at: instant,
  },
  'mandate.reauthorized': {
    checkout_id: text,
    quote_id: text,
    cart_hash: hash,
    payment_mandate_id: text,
    supersedes_payment_mandate_id: text,
    maximum_total_cents: cents,
    currency: usd,
    reauthorized_at: instant,
  },
  'mandate.revoked': {
    checkout_id: text,
    quote_id: text,
    cart_hash: hash,
    payment_mandate_id: text,
    recorded_cents: cents,
    currency: usd,
    reason: optional(text),
    revoked_at: instant,
  },
  'subscription.paused': {
    checkout_id: text,
    line_item_id: text,
    payment_mandate_id: text,
    paid_through: instant,
    paused_at: instant,
  },
  'subscription.resumed': {
    checkout_id: text,
    line_item_id: text,
    payment_mandate_id: text,
    paid_through: instant,
    resumed_at: instant,
  },
  'subscription.cancelled': {
    checkout_id: text,
    line_item_id: text,
    payment_mandate_id: text,
    cancelled_by: cancelledBy,
    reason: optional(text),
    paid_through: instant,
    cancelled_at: instant,
  },
  'settlement.succeeded': {
    checkout_id: text,
    order_id: text,
    quote_id: optional(text),
    payment_mandate_id: text,
    payment_id: text,
    cart_hash: hash,
    amount_cents: cents,
    currency: usd,
    customer_id: optional(text),
    buyer_id: optional(hash),
    payment_receipt_jws: optional(text),
    settled_at: instant,
  },
  'settlement.failed': {
    checkout_id: text,
    order_id: text,
    quote_id: optional(text),
    payment_mandate_id: text,
    payment_id: optional(text),
    cart_hash: hash,
    amount_cents: cents,
    currency: usd,
    failure_code: text,
    failure_message: optional(text),
    customer_id: optional(text),
    buyer_id: optional(hash),
    payment_receipt_jws: optional(text),
    failed_at: instant,
  },
};

/**
 * Answers the event `name` with the fields of `body` that the event names, in their order, and without an absent
 * optional field; it drops every other field. Throws an `Error` that names each missing or invalid field, never its
 * value.
 */
export function webhookEventOf(name: WebhookEventType, body: Readonly<Record<string, unknown>>): WebhookEvent {
  const fields = FIELDS[name];
  const bad = Object.entries(fields).filter(([k, check]) => !check(body[k])).map(([k]) => k);
  if (bad.length > 0) throw new Error(`Malformed ${name} webhook payload: missing or invalid ${bad.join(', ')}`);
  return {event: name, ...pick(fields, body)} as WebhookEvent;
}
