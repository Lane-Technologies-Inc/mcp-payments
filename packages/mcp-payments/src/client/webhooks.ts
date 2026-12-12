/**
 * @file `lane.webhooks`, the two entry points of the webhooks that Lane sends a merchant: the events endpoint
 * (verify, route to the handler of the event, and send a dispute answer to Lane) and the telemetry export endpoint.
 */

import {disputeContestToProto, disputeReceiptFromProto} from '../checkout/delivery.js';
import {ACTOR} from '../checkout/identities.js';
import type {WebhookEventType} from '../definitions.js';
import {centsFromProto, centsToProto, instantFromProto, refusalCodeCodec, reversalStatusCodec} from '../lib/proto.js';
import type {ProcessorClients} from '../transport/connect.js';
import type {WebhookEvent} from '../webhooks/events.js';
import {
  verifyOtlpLogsWebhook,
  verifyWebhook,
  type VerifiedWebhook,
  type WebhookAnswer,
  type WebhookDelivery,
  type WebhookHandlers,
  type WebhookRequest,
  type WebhooksConfig,
} from '../webhooks/verify-webhook.js';

/** The `lane.webhooks` member interface. */
export type LaneWebhooks = {
  /**
   * Verifies one Standard Webhooks delivery to the events endpoint against `webhooks.secret`, runs the handler of
   * its event from `webhooks.on` with the `webhook-id`, sends a dispute answer to Lane, and answers the HTTP status
   * for the merchant to return. Lane can deliver one event more than once; a handler must be idempotent on the
   * `webhook-id`. Throws `TypeError` when the config has no valid `webhooks.secret`.
   */
  handle(input: WebhookRequest): Promise<WebhookAnswer>;
  /**
   * Verifies one Standard Webhooks delivery to the telemetry export endpoint against `webhooks.otlpLogs.secret`,
   * reads its bare OTLP/JSON logs export, runs `webhooks.otlpLogs.handler`, and answers the HTTP status. Throws
   * `TypeError` when the config has no valid `webhooks.otlpLogs`.
   */
  handleOtlpLogs(input: WebhookRequest): Promise<WebhookAnswer>;
};

async function notify<E extends WebhookEventType>(
  on: WebhookHandlers,
  name: E,
  event: Extract<WebhookEvent, {event: E}>,
  delivery: WebhookDelivery,
): Promise<WebhookAnswer> {
  await on[name]?.(event, delivery);
  return {status: 200};
}

async function route(rpc: ProcessorClients, on: WebhookHandlers, {event, id, timestamp}: VerifiedWebhook): Promise<WebhookAnswer> {
  if (event.event === 'settlement.succeeded' || event.event === 'settlement.failed') {
    const answer =
      event.event === 'settlement.succeeded'
        ? await on['settlement.succeeded']?.(event, {id, timestamp})
        : await on['settlement.failed']?.(event, {id, timestamp});
    if (!answer || !('reverse' in answer)) return {status: 200};
    const key = `${event.event}:${event.checkout_id}`;
    const {outcome} = await rpc.checkout.reverseCheckout({
      checkoutId: event.checkout_id,
      actor: ACTOR.toProto('merchant'),
      idempotencyKey: key,
      ...(answer.amountCents !== undefined ? {amountCents: centsToProto(answer.amountCents, 'amount_cents')} : {}),
      ...(answer.reason !== undefined ? {reason: answer.reason} : {}),
    });
    if (outcome.case === 'reversed') {
      const r = outcome.value;
      return {
        status: 200,
        reversal: {
          reversalId: r.reversalId,
          checkoutId: r.checkoutId,
          orderId: r.orderId,
          status: reversalStatusCodec.fromProto(r.status, 'reversed.status'),
          reversedAmountCents: centsFromProto(r.reversedAmountCents, 'reversed.reversed_amount_cents'),
          ...(r.paymentId !== undefined ? {paymentId: r.paymentId} : {}),
          ...(r.reason !== undefined ? {reason: r.reason} : {}),
          reversedAt: instantFromProto(r.reversedAt, 'reversed.reversed_at'),
          duplicate: r.duplicate,
        },
      };
    }
    if (outcome.case !== 'refusal') return {status: 500, error: 'internal: Lane answered with no outcome'};
    const code = refusalCodeCodec.fromProto(outcome.value.code, 'refusal.code');
    return {status: 500, error: `${code}: ${outcome.value.message}`};
  }
  if (event.event !== 'dispute.evidence_requested') return notify(on, event.event, event, {id, timestamp});
  const answer = await on[event.event]?.(event, {id, timestamp});
  if (!answer) return {status: 200};
  const key = `${event.event}:${event.dispute_id}`;
  const {outcome} =
    'accept' in answer
      ? await rpc.dispute.acceptDispute({disputeId: event.dispute_id, idempotencyKey: key, reason: answer.reason})
      : await rpc.dispute.submitDisputeEvidence(disputeContestToProto(event.dispute_id, answer, key));
  if (outcome.case === 'receipt') return {status: 200, receipt: disputeReceiptFromProto(outcome.value)};
  if (outcome.case !== 'refusal') return {status: 500, error: 'internal: Lane answered with no outcome'};
  const code = refusalCodeCodec.fromProto(outcome.value.code, 'refusal.code');
  return {status: 500, error: `${code}: ${outcome.value.message}`};
}

const failed = (err: unknown): WebhookAnswer => ({status: 500, error: err instanceof Error ? err.message : 'the webhook handler threw'});

/**
 * `lane.webhooks`: `handle` verifies one delivery to the events endpoint with `verifyWebhook` and `webhooks.secret`,
 * runs the handler of its event, and sends a dispute answer to Lane as `SubmitDisputeEvidence` or `AcceptDispute` with
 * the idempotency key `dispute.evidence_requested:<dispute_id>`, so a repeat delivery submits once. A correctly signed
 * event type that this SDK version does not know answers 200, runs no handler and calls Lane for nothing.
 * `handleOtlpLogs` verifies one delivery to the telemetry export endpoint with `verifyOtlpLogsWebhook` and
 * `webhooks.otlpLogs.secret`, and runs `webhooks.otlpLogs.handler`. Each answers a `WebhookAnswer` and never throws
 * for a bad delivery, a throwing handler or a failed Lane call; each throws `TypeError` when the config lacks its
 * endpoint or its secret has another form.
 */
export function webhooksThrough(rpc: ProcessorClients, config: WebhooksConfig | undefined): LaneWebhooks {
  return {
    async handle({rawBody, headers}) {
      if (!config?.secret) throw new TypeError('lane.webhooks.handle needs `webhooks.secret` in the config of createLanePayments');
      let verified: VerifiedWebhook | null;
      try {
        verified = verifyWebhook({rawBody, headers, secret: config.secret});
      } catch (err) {
        if (err instanceof TypeError) throw err;
        return {status: 400, error: (err as Error).message};
      }
      if (verified === null) return {status: 200};
      try {
        return await route(rpc, config.on ?? {}, verified);
      } catch (err) {
        return failed(err);
      }
    },
    async handleOtlpLogs({rawBody, headers}) {
      const endpoint = config?.otlpLogs;
      if (!endpoint?.secret) throw new TypeError('lane.webhooks.handleOtlpLogs needs `webhooks.otlpLogs` in the config of createLanePayments');
      let logs;
      try {
        logs = verifyOtlpLogsWebhook({rawBody, headers, secret: endpoint.secret});
      } catch (err) {
        if (err instanceof TypeError) throw err;
        return {status: 400, error: (err as Error).message};
      }
      try {
        await endpoint.handler(logs);
        return {status: 200};
      } catch (err) {
        return failed(err);
      }
    },
  };
}
