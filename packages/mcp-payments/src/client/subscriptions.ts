/**
 * @file `emitSubscription` and `cancelSubscription`, together with their option and result types.
 */

import {randomUUID} from 'node:crypto';
import {authorizationOf, type AuthorizationSummary, type SessionSubscription} from '../checkout/checkout.js';
import {subscriptionOf} from '../checkout/handoff.js';
import {ACTOR} from '../checkout/identities.js';
import {RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import {LaneManagedApiError} from '../transport/connect.js';
import type {Ap2ErrorCode} from '../lib/proto.js';
import {ap2ErrorResult, plainOutboundResult, settled, type Acting} from './base.js';

/** The options of `emitSubscription`: the checkout, the recurring line, and the idempotency key. */
export type EmitSubscriptionOptions = {
  checkoutId: string;
  /** The `product_id` of a recurring line on the checkout's frozen cart. */
  productId: string;
  /** Merchant-set key the processor deduplicates by. Omit it and every call starts a new subscription. */
  idempotencyKey?: string;
};

/** The options of `cancelSubscription`. `content` replaces the text of the result. */
export type CancelSubscriptionOptions = {
  checkoutId: string;
  /** The `product_id` of the subscription's recurring line. */
  productId: string;
  content?: McpToolResult['content'];
};

/**
 * The answer of `emitSubscription`, discriminated by `status`: the recorded subscription, a reauthorization
 * with the approval URL and the key to retry with, or a refusal with its MCP error result. The first period bills
 * under the same window as a charge, so a recorded subscription and a reauthorization carry `authorization` as
 * `emitCharge` does.
 */
export type EmitSubscriptionResult =
  | {
      status: typeof RecordStatus.Recorded;
      duplicate: boolean;
      subscription: SessionSubscription;
      authorization: AuthorizationSummary | null;
      withToolOutput(output?: {
        content?: McpToolResult['content'];
        structuredContent?: Record<string, unknown>;
      }): McpToolResult;
    }
  | {
      status: typeof RecordStatus.ReauthorizationRequired;
      /** The key the SDK sent; retry with it after the buyer approves at `approvalUrl`. */
      idempotencyKey: string;
      approvalUrl: URL;
      authorization: AuthorizationSummary | null;
      response: McpToolResult;
    }
  | {
      status: typeof RecordStatus.Refused;
      errorCode: Ap2ErrorCode;
      message: string;
      response: McpToolResult;
    };

/** The answer of `cancelSubscription`: the MCP result, or a refusal with its MCP error result. */
export type CancelSubscriptionResult =
  | {ok: true; result: McpToolResult}
  | {ok: false; errorCode: Ap2ErrorCode; message: string; response: McpToolResult};

/** Starts the subscription of one recurring line with one `EmitSubscription` call. */
export async function emitSubscription(on: Acting, options: EmitSubscriptionOptions): Promise<EmitSubscriptionResult> {
  const refused = (errorCode: Ap2ErrorCode, message: string): EmitSubscriptionResult => ({
    status: RecordStatus.Refused,
    errorCode,
    message,
    response: ap2ErrorResult(errorCode, message),
  });
  if (!on.ok) return refused(on.errorCode, on.message);
  const res = await on.client.rpc.billing.emitSubscription({
    checkoutId: options.checkoutId,
    actor: ACTOR.toProto(on.actor),
    idempotencyKey: options.idempotencyKey ?? `sub_${randomUUID().replace(/-/g, '')}`,
    productId: options.productId,
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return refused(o.errorCode, o.message);
  if (o.case === 'reauthorizationRequired') {
    const approvalUrl = new URL(o.value.approvalUrl);
    return {
      status: RecordStatus.ReauthorizationRequired,
      idempotencyKey: o.value.idempotencyKey,
      approvalUrl,
      authorization: authorizationOf(o.value.authorization),
      response: plainOutboundResult({
        status: RecordStatus.ReauthorizationRequired,
        checkout_id: o.value.checkoutId,
        approval_url: approvalUrl.href,
        next_step:
          'The first period is over the approved budget. Ask the user to approve a new budget at approval_url, then retry the call.',
      }),
    };
  }
  if (!o.value.subscription) {
    throw new LaneManagedApiError(502, 'EmitSubscription recorded response is missing subscription', undefined, {code: 'internal'});
  }
  const subscription = subscriptionOf(o.value.subscription);
  return {
    status: RecordStatus.Recorded,
    duplicate: o.value.duplicate,
    subscription,
    authorization: authorizationOf(o.value.authorization),
    withToolOutput: (output) =>
      plainOutboundResult(
        {
          status: 'subscription_recorded',
          checkout_id: options.checkoutId,
          product_id: subscription.product_id,
          ...(subscription.paid_through ? {paid_through: subscription.paid_through} : {}),
        },
        output,
      ),
  };
}

/** Stops the subscription of one recurring line with one `CancelSubscription` call. */
export async function cancelSubscription(on: Acting, options: CancelSubscriptionOptions): Promise<CancelSubscriptionResult> {
  const fail = (errorCode: Ap2ErrorCode, message: string): CancelSubscriptionResult => ({
    ok: false,
    errorCode,
    message,
    response: ap2ErrorResult(errorCode, message),
  });
  if (!on.ok) return fail(on.errorCode, on.message);
  const res = await on.client.rpc.billing.cancelSubscription({checkoutId: options.checkoutId, productId: options.productId, actor: ACTOR.toProto(on.actor)});
  const o = settled(res.outcome);
  if (o.case === 'refused') return fail(o.errorCode, o.message);
  return {
    ok: true,
    result: plainOutboundResult(
      {status: 'subscription_cancelled', checkout_id: o.value.checkoutId, product_id: o.value.productId},
      options.content ? {content: options.content} : undefined,
    ),
  };
}
