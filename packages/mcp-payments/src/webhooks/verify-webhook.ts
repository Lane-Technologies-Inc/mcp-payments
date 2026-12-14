/**
 * @file `verifyWebhook`, `verifyOtlpLogsWebhook`, and the `webhooks` config/handler types of `createLanePayments`:
 * Standard Webhooks 1.0.0 HMAC-SHA256 verification over `webhook-id.webhook-timestamp.body` within five minutes of
 * the clock.
 */

import {createHmac, timingSafeEqual} from 'node:crypto';
import type {DisputeEvidenceFile, ProofEvidence, SubmitDisputeEvidenceResult} from '../checkout/delivery.js';
import {WEBHOOK_EVENT_TYPES, type WebhookEventType} from '../definitions.js';
import {readHeader, type HeaderRecord} from '../lib/common.js';
import {isInstant, type Instant} from '../lib/instant.js';
import type {ReversalStatus} from '../lib/proto.js';
import {otlpLogsOf, webhookEventOf, type TelemetryOtlpLogsEvent, type WebhookEvent, type WebhookEventMap} from './events.js';

/**
 * The request headers of a delivery: a Fetch `Headers`, or a record such as Node's `IncomingHttpHeaders`, whose names
 * this SDK reads in any letter case.
 */
export type WebhookHeaders = HeaderRecord;

/**
 * What a handler learns about one delivery besides the event: `id` is the `webhook-id`, the same on every
 * redelivery of one event, so it is the idempotency key; `timestamp` is when the event occurred.
 */
export type WebhookDelivery = {id: string; timestamp: Instant};

/** A verified event delivery: the typed event, its `webhook-id` and the time the event occurred. */
export type VerifiedWebhook = WebhookDelivery & {event: WebhookEvent};

/**
 * What a `dispute.evidence_requested` handler answers: the evidence that the committed proof hash was made from, a
 * summary of 1 to 2000 characters and at most seven files to contest; `{accept: true}` to concede and return the
 * funds; or nothing, to answer later with `lane.disputes` before `respond_by`.
 */
export type DisputeWebhookAnswer =
  | {evidence: ProofEvidence; summary: string; files?: readonly DisputeEvidenceFile[]}
  | {accept: true; reason?: string};

/** What a `settlement.succeeded` or `settlement.failed` handler answers to reverse or refund the checkout directly. */
export type SettlementWebhookAnswer = {
  reverse: true;
  amountCents?: number;
  reason?: string;
};

/** Reversal receipt returned in `WebhookAnswer.reversal` when a settlement webhook handler returns `{reverse: true}`. */
export type WebhookReversalReceipt = {
  reversalId: string;
  checkoutId: string;
  orderId: string;
  status: ReversalStatus;
  reversedAmountCents: number;
  paymentId?: string;
  reason?: string;
  reversedAt: Instant;
  duplicate: boolean;
};

/** Event key accepted by `WebhookHandler.on` and `WebhookHandler.off`: one specific event type or `'*'` for all events. */
export type WebhookEventKey = WebhookEventType | '*';

/** Event payload passed to a callback subscribed to `E` (`WebhookEvent` for `'*'`). */
export type WebhookEventFor<E extends WebhookEventKey> = E extends WebhookEventType ? WebhookEventMap[E] : WebhookEvent;

/** What the handler of each webhook event answers when wired to a Lane client. */
export type WebhookCallbackReturn<E extends WebhookEventKey> = E extends 'dispute.evidence_requested'
  ? DisputeWebhookAnswer | void
  : E extends 'settlement.succeeded' | 'settlement.failed'
    ? SettlementWebhookAnswer | void
    : void;

/**
 * Typed callback for one webhook event `E` (or `'*'` for every verified event). Receives the narrowed event payload
 * and the `WebhookDelivery` metadata (`{id, timestamp}`).
 */
export type WebhookCallback<E extends WebhookEventKey = WebhookEventKey, TActions extends boolean = true> = (
  event: WebhookEventFor<E>,
  delivery: WebhookDelivery,
) => (TActions extends true ? WebhookCallbackReturn<E> : void) | Promise<TActions extends true ? WebhookCallbackReturn<E> : void>;

/**
 * One optional handler per webhook event (plus `'*'` for every verified event), each typed by its event, with the
 * `webhook-id` and the event time as the second argument. Lane can deliver one event more than once and out of order,
 * so a handler must be idempotent on `delivery.id`, which every redelivery of one event repeats, and must read the
 * checkout when the order matters. The dispute answer goes to Lane under one idempotency key per dispute.
 */
export type WebhookHandlers<TActions extends boolean = true> = {
  [E in WebhookEventKey]?: WebhookCallback<E, TActions>;
};

/** Callback for a verified `telemetry.otlp_logs` export delivery. */
export type OtlpLogsCallback = (logs: TelemetryOtlpLogsEvent) => void | Promise<void>;

/**
 * The `webhooks` config of `createLanePayments` and `createWebhookHandler`. Standard Webhooks gives each endpoint its
 * own secret: `secret` signs the events endpoint of `handle`, and `otlpLogs.secret` the telemetry export endpoint of
 * `handleOtlpLogs`. Initial callbacks in `on` and `otlpLogs.handler` are optional; attach callbacks at any time with
 * `.on(event, callback)` and `.onOtlpLogs(callback)`.
 */
export type WebhooksConfig<TActions extends boolean = true> = {
  /** The signing secret (`whsec_` and base64) of the events endpoint; two during a rotation. */
  secret?: string | readonly string[];
  /** Optional initial callbacks by event name (or `'*'`); attach more later with `.on(...)`. */
  on?: WebhookHandlers<TActions>;
  /**
   * The telemetry export endpoint: its signing secret, and an optional initial handler for each
   * `telemetry.otlp_logs` delivery, which must be idempotent on `logs.id`.
   */
  otlpLogs?: {secret: string | readonly string[]; handler?: OtlpLogsCallback};
};

/** One delivery as the merchant's HTTP server received it: the body exactly as received, and the request headers. */
export type WebhookRequest = {rawBody: string; headers: WebhookHeaders};

/**
 * The answer of `lane.webhooks.handle` and `lane.webhooks.handleOtlpLogs`, for the merchant to return over HTTP as
 * `status`. 400 for a delivery that fails the signature, the timestamp tolerance or the schema, and no handler ran;
 * 200 when the handler finished, the event has none, or this SDK version does not know the event; 500 when the
 * handler threw, or Lane refused or did not take its dispute answer, so that Lane delivers the event again. `receipt`
 * is Lane's receipt of a dispute answer; `error` says why for a 400 or a 500, and never holds the secret or the body.
 */
export type WebhookAnswer = {
  status: number;
  receipt?: SubmitDisputeEvidenceResult;
  reversal?: WebhookReversalReceipt;
  error?: string;
};

/** The input of both verifiers: the delivery, the secret or the secrets of its endpoint, and the clock in Unix milliseconds. */
type VerifyInput = {
  rawBody: string;
  headers: WebhookHeaders;
  secret: string | readonly string[];
  now?: () => number;
};

const TOLERANCE_SECONDS = 300;
const SECRET_RE = /^whsec_((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

function keysOf(secret: string | readonly string[]): Buffer[] {
  const secrets = typeof secret === 'string' ? [secret] : secret;
  const keys = secrets.map((s) => Buffer.from(SECRET_RE.exec(typeof s === 'string' ? s.trim() : '')?.[1] ?? '', 'base64'));
  if (keys.length === 0 || keys.some((k) => k.length < 24 || k.length > 64)) {
    throw new TypeError('A webhook secret is whsec_ followed by the base64 of 24 to 64 random bytes');
  }
  return keys;
}

function headerOf(headers: WebhookHeaders, name: string): string {
  const value = readHeader(headers, name);
  if (Array.isArray(value) && value.length > 1) throw new Error(`The ${name} header appears more than once`);
  const text = (typeof value === 'string' ? value : Array.isArray(value) ? value[0] : '')?.trim() ?? '';
  if (text === '') throw new Error(`Missing ${name} header`);
  return text;
}

function verifiedId(input: VerifyInput): string {
  const keys = keysOf(input.secret);
  const id = headerOf(input.headers, 'webhook-id');
  const timestamp = headerOf(input.headers, 'webhook-timestamp');
  const signatures = headerOf(input.headers, 'webhook-signature');
  if (!/^\d{1,15}$/.test(timestamp)) throw new Error('Malformed webhook-timestamp header');
  const age = Math.floor((input.now ?? Date.now)() / 1000) - Number(timestamp);
  if (age > TOLERANCE_SECONDS) throw new Error(`The webhook-timestamp is more than ${TOLERANCE_SECONDS} seconds old`);
  if (age < -TOLERANCE_SECONDS) throw new Error(`The webhook-timestamp is more than ${TOLERANCE_SECONDS} seconds in the future`);
  const signed = `${id}.${timestamp}.${input.rawBody}`;
  const expected = keys.map((key) => Buffer.from(`v1,${createHmac('sha256', key).update(signed, 'utf8').digest('base64')}`));
  const given = signatures.split(' ').filter((s) => s.startsWith('v1,')).map((s) => Buffer.from(s));
  if (!given.some((g) => expected.some((e) => g.length === e.length && timingSafeEqual(g, e)))) {
    throw new Error('No valid v1 signature in the webhook-signature header');
  }
  return id;
}

function jsonOf(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    throw new Error('Webhook body is not JSON');
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Verifies a webhook that Lane sent to the merchant's events endpoint, by the symmetric scheme of Standard Webhooks
 * 1.0.0: it requires the `webhook-id`, `webhook-timestamp` (Unix seconds) and `webhook-signature` headers, refuses a
 * timestamp more than 300 seconds before or after `now` (Unix milliseconds, default `Date.now`), and accepts the
 * delivery when any one `v1,` signature in the space-separated header is the base64 HMAC-SHA256 of
 * `<webhook-id>.<webhook-timestamp>.<rawBody>` under any one `secret`; it ignores a signature of another version. Pass
 * the body exactly as received. Each secret is `whsec_` followed by the base64 of 24 to 64 bytes; pass two during a
 * rotation. Only then it reads the body, the `{type, timestamp, data}` envelope, and answers the typed event with
 * only the fields of its type, the `webhook-id` and the `timestamp` of the event, or `null` for a correctly signed type
 * that this SDK version does not know. It throws an `Error` for a missing, repeated or malformed header, a timestamp
 * outside the tolerance, no valid signature, a body that is not JSON or not the envelope, and a known event with a
 * missing or invalid field; the message never holds the secret, a signature or the body. It throws a `TypeError` for
 * a secret of another form.
 */
export function verifyWebhook(input: VerifyInput): VerifiedWebhook | null {
  const id = verifiedId(input);
  const body = jsonOf(input.rawBody);
  const bad = (field: string) => new Error(`Webhook body is not a Standard Webhooks envelope: missing or invalid ${field}`);
  if (!isRecord(body) || typeof body.type !== 'string' || body.type === '') throw bad('type');
  if (!isInstant(body.timestamp)) throw bad('timestamp');
  if (!isRecord(body.data)) throw bad('data');
  if (!WEBHOOK_EVENT_TYPES.includes(body.type as WebhookEventType)) return null;
  return {id, timestamp: body.timestamp, event: webhookEventOf(body.type as WebhookEventType, body.data)};
}

/**
 * Verifies a delivery to the merchant's telemetry export endpoint with the same headers and checks as
 * `verifyWebhook`, then reads the body as a bare OTLP/JSON `ExportLogsServiceRequest`. It answers the `webhook-id`,
 * the typed document and the exact signed bytes, which a merchant can POST unchanged to an OTLP collector at
 * `/v1/logs`. It throws as `verifyWebhook` does, and an `Error` for a document that breaks the OTLP/JSON rules.
 */
export function verifyOtlpLogsWebhook(input: VerifyInput): TelemetryOtlpLogsEvent {
  const id = verifiedId(input);
  return {id, body: otlpLogsOf(jsonOf(input.rawBody)), raw_body: input.rawBody};
}
