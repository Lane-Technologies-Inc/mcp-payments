/**
 * @file Subscription RPC helpers (`emitSubscriptionRpc`, `cancelSubscription`), `singleRecurringLineItemId`, and
 * their option and result types. Subscription billing is exposed through `emitCharge`, which derives when to invoke
 * `EmitSubscription` versus `EmitCharge`.
 */

import type {LineItem} from '../line-items/prices.js';
import {authorizationOf, type AuthorizationSummary, type SessionSubscription} from '../checkout/checkout.js';
import {subscriptionOf} from '../checkout/handoff.js';
import {ACTOR} from '../checkout/identities.js';
import {RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import {LanePaymentsError} from '../transport/connect.js';
import {
  okRefused,
  plainOutboundResult,
  reauthorizationResult,
  settled,
  statusRefused,
  type Acting,
  type OkRefused,
  type ReauthorizationRequiredResult,
  type StatusRefused,
} from './base.js';

/** Recorded recurring subscription start and authorization window state returned by `emitCharge`. */
export type SubscriptionRecordedResult = {
  status: typeof RecordStatus.Recorded;
  kind: 'subscription';
  duplicate: boolean;
  receipt?: undefined;
  subscription: SessionSubscription;
  authorization: AuthorizationSummary | null;
  withToolOutput(output?: {
    content?: McpToolResult['content'];
    structuredContent?: Record<string, unknown>;
  }): McpToolResult;
};

/** Options for `client.cancelSubscription`: the checkout, the recurring line item, and optional tool output text. */
export type CancelSubscriptionOptions = {
  checkoutId: string;
  /** The `id` of the subscription's recurring line item. */
  lineItemId: string;
  content?: McpToolResult['content'];
};

/** The answer of `cancelSubscription`: the MCP result, or a refusal with its MCP error result. */
export type CancelSubscriptionResult = {ok: true; result: McpToolResult} | OkRefused;

const SUBSCRIPTION_REAUTH_NEXT_STEP = {
  wallet:
    'The first period requires reauthorization. Call the tool of a wallet in wallets with the checkout_url, or share the approval_url of the hosted wallet, then retry the call.',
  hosted:
    'The first period is over the approved budget. Share the approval_url of the hosted wallet in wallets for a new budget, then retry the call.',
} as const;

/** Resolves the single recurring line item id from a checkout's frozen cart, throwing `TypeError` when absent or ambiguous. */
export function singleRecurringLineItemId(lineItems: readonly LineItem[], caller: string): string {
  const recurring = lineItems.filter((l) => l.price.type === 'recurring');
  if (recurring.length === 1) return recurring[0]!.id;
  if (recurring.length === 0) {
    throw new TypeError(`${caller} found no recurring line item on this checkout`);
  }
  throw new TypeError(`${caller} found multiple recurring line items on this checkout; pass lineItemId`);
}

/**
 * Starts the subscription of one recurring line item via `BillingService.EmitSubscription`. Called internally by
 * `emitCharge` when the target line item is derived to be recurring.
 */
export async function emitSubscriptionRpc(
  on: Extract<Acting, {ok: true}>,
  checkoutId: string,
  lineItemId: string,
  idempotencyKey: string,
): Promise<SubscriptionRecordedResult | ReauthorizationRequiredResult | StatusRefused> {
  const res = await on.client.rpc.billing.emitSubscription({
    checkoutId,
    actor: ACTOR.toProto(on.actor),
    idempotencyKey,
    lineItemId,
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return statusRefused(o.errorCode, o.message);
  if (o.case === 'reauthorizationRequired') {
    return reauthorizationResult(o.value, on.client.supportedPaymentMethods, SUBSCRIPTION_REAUTH_NEXT_STEP);
  }
  if (!o.value.subscription) {
    throw new LanePaymentsError(502, 'EmitSubscription recorded response is missing subscription', undefined, {code: 'internal'});
  }
  const subscription = subscriptionOf(o.value.subscription);
  return {
    status: RecordStatus.Recorded,
    kind: 'subscription',
    duplicate: o.value.duplicate,
    subscription,
    authorization: authorizationOf(o.value.authorization),
    withToolOutput: (output) =>
      plainOutboundResult(
        {
          status: 'subscription_recorded',
          checkout_id: checkoutId,
          line_item_id: subscription.line_item_id,
          ...(subscription.paid_through ? {paid_through: subscription.paid_through} : {}),
        },
        output,
      ),
  };
}

/** Stops the subscription of one recurring line item with one `CancelSubscription` call. */
export async function cancelSubscription(
  on: Acting,
  options: CancelSubscriptionOptions,
): Promise<CancelSubscriptionResult> {
  const checkoutId = typeof options.checkoutId === 'string' ? options.checkoutId.trim() : '';
  const lineItemId = typeof options.lineItemId === 'string' ? options.lineItemId.trim() : '';
  if (!checkoutId) throw new TypeError('cancelSubscription requires a non-empty checkoutId');
  if (!lineItemId) throw new TypeError('cancelSubscription requires a non-empty lineItemId');
  if (!on.ok) return okRefused(on.errorCode, on.message);
  const res = await on.client.rpc.billing.cancelSubscription({
    checkoutId,
    lineItemId,
    actor: ACTOR.toProto(on.actor),
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return okRefused(o.errorCode, o.message);
  return {
    ok: true,
    result: plainOutboundResult(
      {status: 'subscription_cancelled', checkout_id: o.value.checkoutId, line_item_id: o.value.lineItemId},
      options.content ? {content: options.content} : undefined,
    ),
  };
}
