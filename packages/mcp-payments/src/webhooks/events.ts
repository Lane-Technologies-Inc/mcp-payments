/**
 * @file The webhook events and OTLP/JSON logs documents that Lane sends to a merchant, and their payload validators.
 */

import {CURRENCY, MAX_TELEMETRY_EVENTS_PER_BATCH, type WebhookEventType} from '../definitions.js';
import {isInstant, type Instant} from '../lib/instant.js';
import {
  AP2_ERROR_CODES,
  cancellationSourceCodec,
  disputeSourceCodec,
  telemetryEventTypeCodec,
  type Ap2ErrorCode,
  type CancellationSource,
  type DisputeSource,
  type TelemetryEventType,
} from '../lib/proto.js';

/** An OTLP `AnyValue` in JSON form. An integer travels as a decimal string in `intValue`. */
export type OtlpAnyValue =
  | {stringValue: string}
  | {boolValue: boolean}
  | {intValue: string}
  | {doubleValue: number}
  | {arrayValue: {values: OtlpAnyValue[]}}
  | {kvlistValue: {values: OtlpKeyValue[]}};

/** One OTLP attribute: a key and its value. */
export type OtlpKeyValue = {
  key: string;
  value: OtlpAnyValue;
};

/**
 * The OTLP log record of one payment event: the time and the observed time in Unix nanoseconds as decimal strings,
 * the severity number as an integer (9 `INFO`, 13 `WARN`), the event name `lane.<type>`, the type as the body, and
 * the attributes.
 */
export type OtlpLogRecord = {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: number;
  severityText: string;
  eventName: string;
  body: OtlpAnyValue;
  attributes: OtlpKeyValue[];
};

/** The log records of one instrumentation scope: the processor names it `mcp_payments.processor.v1` with `API_VERSION`. */
export type OtlpScopeLogs = {
  scope: {
    name: string;
    version: string;
  };
  logRecords: OtlpLogRecord[];
};

/** The scope logs of one resource, with the resource attributes, for example `service.name`. */
export type OtlpResourceLogs = {
  resource: {
    attributes: OtlpKeyValue[];
  };
  scopeLogs: OtlpScopeLogs[];
};

/**
 * The OTLP/JSON body of an OTLP/HTTP `ExportLogsServiceRequest`, which has the fields of `LogsData`. A collector
 * takes it unchanged as a `POST /v1/logs` with `Content-Type: application/json`.
 */
export type OtlpExportLogsServiceRequest = {
  resourceLogs: OtlpResourceLogs[];
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const decimal = (v: unknown): boolean => typeof v === 'string' && /^\d+$/.test(v);
const listOf = (v: unknown, each: (item: unknown) => boolean): boolean => Array.isArray(v) && v.every(each);

function anyValue(v: unknown): boolean {
  if (!isObject(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== 1) return false;
  const x = v[keys[0]!];
  switch (keys[0]) {
    case 'stringValue':
      return typeof x === 'string';
    case 'boolValue':
      return typeof x === 'boolean';
    case 'intValue':
      return typeof x === 'string' && /^-?\d+$/.test(x);
    case 'doubleValue':
      return typeof x === 'number' && Number.isFinite(x);
    case 'arrayValue':
      return isObject(x) && listOf(x.values, anyValue);
    case 'kvlistValue':
      return isObject(x) && listOf(x.values, keyValue);
    default:
      return false;
  }
}

const keyValue = (v: unknown): boolean => isObject(v) && typeof v.key === 'string' && v.key !== '' && anyValue(v.value);

const logRecord = (v: unknown): boolean =>
  isObject(v) &&
  decimal(v.timeUnixNano) &&
  decimal(v.observedTimeUnixNano) &&
  Number.isInteger(v.severityNumber) &&
  (v.severityNumber as number) >= 1 &&
  (v.severityNumber as number) <= 24 &&
  typeof v.severityText === 'string' &&
  typeof v.eventName === 'string' &&
  v.eventName !== '' &&
  anyValue(v.body) &&
  listOf(v.attributes, keyValue);

const scopeLogs = (v: unknown): boolean =>
  isObject(v) && isObject(v.scope) && typeof v.scope.name === 'string' && typeof v.scope.version === 'string' && listOf(v.logRecords, logRecord);

const resourceLogs = (v: unknown): boolean => isObject(v) && isObject(v.resource) && listOf(v.resource.attributes, keyValue) && listOf(v.scopeLogs, scopeLogs);

/**
 * Answers `body` as the OTLP logs document of a `telemetry.otlp_logs` delivery. Throws an `Error` when it breaks the
 * OTLP/JSON rules that Lane sends by: lowerCamelCase keys, 64-bit integers and times as decimal strings, the
 * severity as an integer enum value, one member per `AnyValue`, or more than `MAX_TELEMETRY_EVENTS_PER_BATCH` log
 * records. It ignores a field that it does not know, as an OTLP receiver must.
 */
export function otlpLogsOf(body: unknown): OtlpExportLogsServiceRequest {
  if (!isObject(body) || !listOf(body.resourceLogs, resourceLogs)) {
    throw new Error('Malformed telemetry.otlp_logs webhook payload: not an OTLP/JSON logs export');
  }
  const doc = body as OtlpExportLogsServiceRequest;
  const records = doc.resourceLogs.reduce((n, r) => n + r.scopeLogs.reduce((m, s) => m + s.logRecords.length, 0), 0);
  if (records > MAX_TELEMETRY_EVENTS_PER_BATCH) {
    throw new Error(`Malformed telemetry.otlp_logs webhook payload: more than ${MAX_TELEMETRY_EVENTS_PER_BATCH} log records`);
  }
  return doc;
}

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
  cart_id: string;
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
  cart_id: string;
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
  cart_id: string;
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
  cart_id: string;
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
  cart_id: string;
  cart_hash: string;
  payment_mandate_id: string;
  supersedes_payment_mandate_id: string;
  maximum_total_cents: number;
  currency: typeof CURRENCY;
  reauthorized_at: Instant;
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

/** One line item of the cart of a `TelemetryEvent`; `amount_cents` is the whole line, for a fixed price only. */
export type TelemetryLine = {
  line_item_id: string;
  quantity: number;
  amount_cents?: number;
};

/**
 * One payment event that Lane derived from one rpc of the merchant: its type, the rpc (`operation`), when it
 * happened, the MCP resource it is for, and the ids and amounts in integer cents that the type has. `lines` is `[]`
 * when the event has no cart. It holds no buyer personal data, no card data, no tool arguments and no mandate
 * claims: `buyer_id` is the pairwise hash, and `customer_id` is present only when the merchant sent one.
 */
export type TelemetryEvent = {
  type: TelemetryEventType;
  operation: string;
  occurred_at: Instant;
  resource: string;
  tool?: string;
  checkout_id?: string;
  order_id?: string;
  payment_id?: string;
  payment_mandate_id?: string;
  cart_hash?: string;
  lines: TelemetryLine[];
  line_item_id?: string;
  amount_cents?: number;
  maximum_total_cents?: number;
  currency?: typeof CURRENCY;
  refusal_code?: Ap2ErrorCode;
  duration_ms: number;
  buyer_id?: string;
  customer_id?: string;
  client_resource?: string;
};

/**
 * `telemetry.events`: a batch of 1 to `MAX_TELEMETRY_EVENTS_PER_BATCH` payment events of one merchant org in one
 * environment, from `window_start` to `window_end`. Lane can deliver one batch more than once and out of order, so a
 * handler deduplicates on `batch_id`. `dropped_count` counts the events that Lane dropped before this batch.
 */
export type TelemetryEventsEvent = {
  event: 'telemetry.events';
  batch_id: string;
  window_start: Instant;
  window_end: Instant;
  events: TelemetryEvent[];
  dropped_count: number;
};

/**
 * `telemetry.otlp_logs`: the events of one `telemetry.events` batch as an OpenTelemetry logs export, delivered to the
 * merchant's telemetry export endpoint, not to the events endpoint. `id` is the `webhook-id`, `body` the OTLP/JSON
 * document, and `raw_body` the exact bytes that Lane signed, which a handler can POST unchanged to an OTLP collector at
 * `/v1/logs` with `Content-Type: application/json`. Each log record carries the batch id as `lane.batch.id`.
 */
export type TelemetryOtlpLogsEvent = {
  id: string;
  body: OtlpExportLogsServiceRequest;
  raw_body: string;
};

/** `settlement.succeeded`: the processor settled a closed checkout and captured `amount_cents`. */
export type SettlementSucceededEvent = {
  event: 'settlement.succeeded';
  checkout_id: string;
  order_id: string;
  cart_id?: string;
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
  cart_id?: string;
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
  | SubscriptionPausedEvent
  | SubscriptionResumedEvent
  | SubscriptionCancelledEvent
  | TelemetryEventsEvent
  | SettlementSucceededEvent
  | SettlementFailedEvent;

/** Map from each webhook event type name to its typed event payload. */
export type WebhookEventMap = {
  [E in WebhookEventType]: Extract<WebhookEvent, {event: E}>;
};

/** A webhook event type that the envelope names in `type`; `telemetry.otlp_logs` has no envelope. */
export type BodyEventType = Exclude<WebhookEventType, 'telemetry.otlp_logs'>;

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
const count: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 0xffffffff;
const oneOf =
  (values: readonly string[]): Check =>
  (v) =>
    (values as readonly unknown[]).includes(v);

/** The checks of the fields of one event or message, by field name. */
type Fields = Readonly<Record<string, Check>>;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === 'object' && v !== null && !Array.isArray(v);
const valid = (fields: Fields, v: unknown): boolean => isRecord(v) && Object.entries(fields).every(([k, check]) => check(v[k]));
const pick = (fields: Fields, v: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(Object.keys(fields).flatMap((k) => (v[k] === undefined ? [] : [[k, v[k]]])));

const LINE: Fields = {
  line_item_id: text,
  quantity: (v) => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= 0x7fffffff,
  amount_cents: optional(cents),
};

const TELEMETRY_EVENT: Fields = {
  type: oneOf(telemetryEventTypeCodec.values),
  operation: text,
  occurred_at: instant,
  resource: url,
  tool: optional(text),
  checkout_id: optional(text),
  order_id: optional(text),
  payment_id: optional(text),
  payment_mandate_id: optional(text),
  cart_hash: optional(hash),
  lines: (v) => Array.isArray(v) && v.every((l) => valid(LINE, l)),
  line_item_id: optional(text),
  amount_cents: optional(cents),
  maximum_total_cents: optional(cents),
  currency: optional(usd),
  refusal_code: optional(oneOf(AP2_ERROR_CODES)),
  duration_ms: count,
  buyer_id: optional(hash),
  customer_id: optional(text),
  client_resource: optional(url),
};

const telemetryEventOf = (e: Readonly<Record<string, unknown>>) => ({
  ...pick(TELEMETRY_EVENT, e),
  lines: (e.lines as Readonly<Record<string, unknown>>[]).map((l) => pick(LINE, l)),
});

const FIELDS: {readonly [E in BodyEventType]: Fields} = {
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
    cart_id: text,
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
    cart_id: text,
    cart_hash: hash,
    declined_at: instant,
  },
  'mandate.expired': {
    checkout_id: text,
    cart_id: text,
    cart_hash: hash,
    payment_mandate_id: optional(text),
    expired_at: instant,
  },
  'mandate.cancelled': {
    checkout_id: text,
    cart_id: text,
    cart_hash: hash,
    payment_mandate_id: optional(text),
    payment_id: optional(text),
    cancelled_by: cancelledBy,
    reason: optional(text),
    cancelled_at: instant,
  },
  'mandate.reauthorized': {
    checkout_id: text,
    cart_id: text,
    cart_hash: hash,
    payment_mandate_id: text,
    supersedes_payment_mandate_id: text,
    maximum_total_cents: cents,
    currency: usd,
    reauthorized_at: instant,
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
  'telemetry.events': {
    batch_id: text,
    window_start: instant,
    window_end: instant,
    events: (v) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_TELEMETRY_EVENTS_PER_BATCH && v.every((e) => valid(TELEMETRY_EVENT, e)),
    dropped_count: count,
  },
  'settlement.succeeded': {
    checkout_id: text,
    order_id: text,
    cart_id: optional(text),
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
    cart_id: optional(text),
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

/** The fields of a `TelemetryEvent` and of a `TelemetryLine`, in proto order, with their checks. */
export const TELEMETRY_FIELDS = {event: TELEMETRY_EVENT, line: LINE} as const;

/**
 * Answers the event `name` with the fields of `body` that the event names, in their order, and without an absent
 * optional field; it drops every other field. Throws an `Error` that names each missing or invalid field, never its
 * value.
 */
export function webhookEventOf(name: BodyEventType, body: Readonly<Record<string, unknown>>): WebhookEvent {
  const fields = FIELDS[name];
  const bad = Object.entries(fields).filter(([k, check]) => !check(body[k])).map(([k]) => k);
  if (bad.length > 0) throw new Error(`Malformed ${name} webhook payload: missing or invalid ${bad.join(', ')}`);
  const event = {event: name, ...pick(fields, body)};
  if (name !== 'telemetry.events') return event as WebhookEvent;
  return {...event, events: (body.events as Readonly<Record<string, unknown>>[]).map(telemetryEventOf)} as WebhookEvent;
}
