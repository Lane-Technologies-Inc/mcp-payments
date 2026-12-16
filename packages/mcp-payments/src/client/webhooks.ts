/**
 * @file `lane.webhooks`, which verifies Standard Webhooks deliveries, calls the merchant's callbacks and sends their
 * dispute and settlement answers to Lane.
 */

import {disputeContestToProto, disputeReceiptFromProto} from '../checkout/delivery.js';
import {ACTOR} from '../checkout/identities.js';
import {centsToProto, refusalCodeCodec} from '../lib/proto.js';
import type {ProcessorClients} from '../transport/connect.js';
import type {WebhookEvent} from '../webhooks/events.js';
import {WebhookHandler} from '../webhooks/handler.js';
import type {
  DisputeWebhookAnswer,
  SettlementWebhookAnswer,
  WebhookAnswer,
  WebhooksConfig,
} from '../webhooks/verify-webhook.js';
import {reversalReceiptFromProto} from './settlement.js';

/** The `lane.webhooks` member, a `WebhookHandler` that sends dispute and settlement answers to Lane. */
export type LaneWebhooks = WebhookHandler<true>;

function rpcRefusalAnswer(outcome: {case: string | undefined; value?: unknown}): WebhookAnswer {
  if (outcome.case !== 'refusal') return {status: 500, error: 'internal: Lane answered with no outcome'};
  const refusal = outcome.value as {code: number; message: string};
  const code = refusalCodeCodec.fromProto(refusal.code, 'refusal.code');
  return {status: 500, error: `${code}: ${refusal.message}`};
}

async function executeLaneAction(rpc: ProcessorClients, event: WebhookEvent, answer: unknown): Promise<WebhookAnswer> {
  if (event.event === 'settlement.succeeded' || event.event === 'settlement.failed') {
    const action = answer as SettlementWebhookAnswer;
    if (!action || typeof action !== 'object' || !('reverse' in action)) return {status: 200};
    const key = `${event.event}:${event.checkout_id}`;
    const {outcome} = await rpc.checkout.reverseCheckout({
      checkoutId: event.checkout_id,
      actor: ACTOR.toProto('merchant'),
      idempotencyKey: key,
      ...(action.amountCents !== undefined ? {amountCents: centsToProto(action.amountCents, 'amount_cents')} : {}),
      ...(action.reason !== undefined ? {reason: action.reason} : {}),
    });
    if (outcome.case === 'reversed') return {status: 200, reversal: reversalReceiptFromProto(outcome.value)};
    return rpcRefusalAnswer(outcome);
  }
  if (event.event === 'dispute.evidence_requested') {
    const action = answer as DisputeWebhookAnswer;
    if (!action || typeof action !== 'object') return {status: 200};
    const key = `${event.event}:${event.dispute_id}`;
    const {outcome} =
      'accept' in action
        ? await rpc.dispute.acceptDispute({disputeId: event.dispute_id, idempotencyKey: key, reason: action.reason})
        : await rpc.dispute.submitDisputeEvidence(disputeContestToProto(event.dispute_id, action, key));
    if (outcome.case === 'receipt') return {status: 200, receipt: disputeReceiptFromProto(outcome.value)};
    return rpcRefusalAnswer(outcome);
  }
  return {status: 200};
}

/**
 * Builds `lane.webhooks`. It sends dispute answers and settlement reversals through `rpc`, with the idempotency keys
 * `dispute.evidence_requested:<dispute_id>` and `<event>:<checkout_id>`.
 */
export function webhooksThrough(rpc: ProcessorClients, config: WebhooksConfig | undefined): LaneWebhooks {
  return new WebhookHandler<true>(config, (event, answer) => executeLaneAction(rpc, event, answer));
}
