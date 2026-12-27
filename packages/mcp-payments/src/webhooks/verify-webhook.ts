/**
 * @file The Standard Webhooks check of a delivery, and the types of the webhook config and callbacks.
 */

import {base64Decode, hmacSha256Base64, timingSafeEqualBytes, utf8ByteLength, utf8Encode} from '../lib/web-crypto.js';
import type {DisputeEvidenceFile, ProofEvidence, SubmitDisputeEvidenceResult} from '../checkout/delivery.js';
import {WEBHOOK_EVENT_TYPES, type WebhookEventType} from '../definitions.js';
import {readHeader, type HeaderRecord} from '../lib/common.js';
import {isInstant, type Instant} from '../lib/instant.js';
import type {ReversalStatus} from '../lib/proto.js';
import {webhookEventOf, type WebhookEvent, type WebhookEventMap} from './events.js';

/**
 * The request headers of a delivery, as a Fetch `Headers` or a record such as Node's `IncomingHttpHeaders`, whose names
 * can have any letter case.
 */
export type WebhookHeaders = HeaderRecord;

/**
 * One delivery of an event. `id` is the `webhook-id`, the same on every redelivery of one event, so it is the
 * idempotency key. `timestamp` is when the event occurred.
 */
export type WebhookDelivery = {id: string; timestamp: Instant};

/** A verified delivery and its event. */
export type VerifiedWebhook = WebhookDelivery & {event: WebhookEvent};

/**
 * What a `dispute.evidence_requested` handler answers. To contest, it answers the evidence that the committed proof
 * hash was made from, a summary of 1 to 2000 characters and at most seven files. `{accept: true}` concedes and returns
 * the funds. A handler that answers nothing can answer later with `lane.disputes`, before `respond_by`.
 */
export type DisputeWebhookAnswer =
  | {evidence: ProofEvidence; summary: string; files?: readonly DisputeEvidenceFile[]}
  | {accept: true; reason?: string};

/** What a `settlement.succeeded` or `settlement.failed` handler answers to reverse or refund the checkout. */
export type SettlementWebhookAnswer = {
  reverse: true;
  amountCents?: number;
  reason?: string;
};

/** The receipt of a reversal that a settlement handler asked for with `{reverse: true}`. */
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

/** One webhook event type, or `'*'` for all events. */
export type WebhookEventKey = WebhookEventType | '*';

/** The event that a callback for `E` receives. */
export type WebhookEventFor<E extends WebhookEventKey> = E extends WebhookEventType ? WebhookEventMap[E] : WebhookEvent;

/** What the callback of `E` can answer on the handler of a Lane client. */
export type WebhookCallbackReturn<E extends WebhookEventKey> = E extends 'dispute.evidence_requested'
  ? DisputeWebhookAnswer | void
  : E extends 'settlement.succeeded' | 'settlement.failed'
    ? SettlementWebhookAnswer | void
    : void;

/** The callback for one webhook event, or for every verified event with `'*'`. */
export type WebhookCallback<E extends WebhookEventKey = WebhookEventKey, TActions extends boolean = true> = (
  event: WebhookEventFor<E>,
  delivery: WebhookDelivery,
) => (TActions extends true ? WebhookCallbackReturn<E> : void) | Promise<TActions extends true ? WebhookCallbackReturn<E> : void>;

/**
 * One optional handler for each webhook event, and `'*'` for every verified event. Lane can deliver one event more than
 * once and out of order, so a handler must be idempotent on `delivery.id`, and must read the checkout when the order
 * matters. The dispute answer goes to Lane under one idempotency key per dispute.
 */
export type WebhookHandlers<TActions extends boolean = true> = {
  [E in WebhookEventKey]?: WebhookCallback<E, TActions>;
};

/** The `webhooks` config of `createLanePayments`, and the config of `createWebhookHandler`. */
export type WebhooksConfig<TActions extends boolean = true> = {
  /** The signing secret of the events endpoint, `whsec_` and base64. Give two during a rotation. */
  secret?: string | readonly string[];
  /** The first callbacks, by event name or `'*'`. Add more later with `.on(...)`. */
  on?: WebhookHandlers<TActions>;
};

/** One delivery as the merchant's HTTP server received it, with the body exactly as received. */
export type WebhookRequest = {rawBody: string; headers: WebhookHeaders};

/**
 * The answer of `lane.webhooks.handle`. The merchant returns `status` over HTTP. It is 400 for a delivery that fails
 * the signature, the timestamp tolerance or the schema, and then no handler ran. It is 200 when the handler finished,
 * the event has none, or this SDK version does not know the event. It is 500 when the handler threw, or Lane refused or
 * did not take its answer, so that Lane delivers the event again. `receipt` is Lane's receipt of a dispute answer.
 * `error` says why for a 400 or a 500.
 */
export type WebhookAnswer = {
  status: number;
  receipt?: SubmitDisputeEvidenceResult;
  reversal?: WebhookReversalReceipt;
  error?: string;
};

/** The input of `verifyWebhook`. `now` answers Unix milliseconds. */
type VerifyInput = {
  rawBody: string;
  headers: WebhookHeaders;
  secret: string | readonly string[];
  now?: () => number;
};

const TOLERANCE_SECONDS = 300;
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
const MAX_WEBHOOK_SIGNATURES = 16;
const MAX_WEBHOOK_SIGNATURE_HEADER_CHARS = 4096;
const SECRET_RE = /^whsec_((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

function keysOf(secret: string | readonly string[]): Uint8Array[] {
  const secrets = typeof secret === 'string' ? [secret] : secret;
  const keys = secrets.map((s) => {
    const match = SECRET_RE.exec(typeof s === 'string' ? s.trim() : '');
    return match ? base64Decode(match[1]!) : new Uint8Array(0);
  });
  if (keys.length === 0 || keys.some((k) => k.byteLength < 24 || k.byteLength > 64)) {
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

async function verifiedId(input: VerifyInput): Promise<string> {
  const keys = keysOf(input.secret);
  const id = headerOf(input.headers, 'webhook-id');
  const timestamp = headerOf(input.headers, 'webhook-timestamp');
  const signatures = headerOf(input.headers, 'webhook-signature');
  if (!/^\d{1,15}$/.test(timestamp)) throw new Error('Malformed webhook-timestamp header');
  const age = Math.floor((input.now ?? Date.now)() / 1000) - Number(timestamp);
  if (age > TOLERANCE_SECONDS) throw new Error(`The webhook-timestamp is more than ${TOLERANCE_SECONDS} seconds old`);
  if (age < -TOLERANCE_SECONDS) throw new Error(`The webhook-timestamp is more than ${TOLERANCE_SECONDS} seconds in the future`);
  if (typeof input.rawBody !== 'string') throw new TypeError('Webhook rawBody must be a string');
  if (utf8ByteLength(input.rawBody) > MAX_WEBHOOK_BODY_BYTES) {
    throw new Error(`Webhook body exceeds ${MAX_WEBHOOK_BODY_BYTES} bytes`);
  }
  if (signatures.length > MAX_WEBHOOK_SIGNATURE_HEADER_CHARS) {
    throw new Error(`The webhook-signature header exceeds ${MAX_WEBHOOK_SIGNATURES} signatures`);
  }
  const tokens = signatures.split(' ').filter((s) => s.length > 0);
  if (tokens.length > MAX_WEBHOOK_SIGNATURES) {
    throw new Error(`The webhook-signature header exceeds ${MAX_WEBHOOK_SIGNATURES} signatures`);
  }
  const given = tokens.filter((s) => s.startsWith('v1,')).map((s) => utf8Encode(s));
  if (given.length === 0) {
    throw new Error('No valid v1 signature in the webhook-signature header');
  }
  const signed = `${id}.${timestamp}.${input.rawBody}`;
  const expected = await Promise.all(keys.map(async (key) => utf8Encode(`v1,${await hmacSha256Base64(key, signed)}`)));
  if (!given.some((g) => expected.some((e) => timingSafeEqualBytes(g, e)))) {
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
 * 1.0.0. Answers the typed event with its delivery, or `null` for a correctly signed type that this SDK version does
 * not know. Pass the body exactly as received. One `v1` signature that is valid under any one `secret` is enough. Each
 * secret is `whsec_` followed by the base64 of 24 to 64 bytes. Pass two during a rotation. The `webhook-timestamp` must
 * be within 300 seconds of `now`, which is `Date.now` by default.
 *
 * Throws an `Error` for a missing, repeated or malformed header, a timestamp outside the tolerance, no valid signature,
 * a body that is not JSON or not a `{type, timestamp, data}` envelope, and a known event with a missing or invalid
 * field. The message never holds the secret, a signature or the body. Throws a `TypeError` for a secret of another
 * form.
 */
export async function verifyWebhook(input: VerifyInput): Promise<VerifiedWebhook | null> {
  const id = await verifiedId(input);
  const body = jsonOf(input.rawBody);
  const bad = (field: string) => new Error(`Webhook body is not a Standard Webhooks envelope: missing or invalid ${field}`);
  if (!isRecord(body) || typeof body.type !== 'string' || body.type === '') throw bad('type');
  if (!isInstant(body.timestamp)) throw bad('timestamp');
  if (!isRecord(body.data)) throw bad('data');
  if (!WEBHOOK_EVENT_TYPES.includes(body.type as WebhookEventType)) return null;
  return {id, timestamp: body.timestamp, event: webhookEventOf(body.type as WebhookEventType, body.data)};
}
