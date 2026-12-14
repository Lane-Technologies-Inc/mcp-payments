/**
 * @file Actor-bound checkout clients (`CheckoutClient`, `CallerClient`, `MerchantClient`) and mandate read helpers
 * (`listMandates`, `mandateGraph`).
 */

import type {Checkout} from '../checkout/checkout.js';
import type {StartBillingSessionOptions} from '../checkout/handoff.js';
import type {PersistedMandateRecord} from '../mandates/mandate.js';
import {graphOf, recordOf, type MandateGraph} from '../mandates/receipts.js';
import {ActorClient, actingOf, answered, callerOf, deriveActor, type LaneClient} from './base.js';
import {emitCharge, emitCharges, type EmitChargeOptions, type EmitChargeResult, type EmitChargesItem} from './charges.js';
import {updatePricing, type UpdatePricingOptions, type UpdatePricingResult} from './pricing.js';
import {startBillingSession} from './require-payment.js';
import {
  BillingSession,
  PaidCheckout,
  getCheckout,
  type BillingSessionRef,
  type StartBillingSessionResult,
} from './session-cart.js';
import {
  cancelCheckout,
  closeCheckout,
  reverseCheckout,
  updateReceipt,
  type CancelCheckoutOptions,
  type CancelCheckoutResult,
  type CloseCheckoutOptions,
  type CloseCheckoutResult,
  type ReverseCheckoutOptions,
  type ReverseCheckoutResult,
  type UpdateReceiptInput,
  type UpdateReceiptResult,
} from './settlement.js';
import {cancelSubscription, type CancelSubscriptionOptions, type CancelSubscriptionResult} from './subscriptions.js';

/** Answers every stored mandate of the checkout, in the order the store received them. */
export async function listMandates(client: LaneClient, checkoutId: string): Promise<PersistedMandateRecord[]> {
  const res = await client.rpc.checkout.listCheckoutMandates({checkoutId});
  return answered(res.outcome).value.mandates.map((m, i) => recordOf(m, `mandates[${i}]`));
}

/** Answers the mandates reachable from the checkout, their links, and the charge receipts of the checkout in Lane's order. */
export async function mandateGraph(client: LaneClient, checkoutId: string): Promise<MandateGraph> {
  return graphOf(answered((await client.rpc.checkout.getCheckoutMandateGraph({checkoutId})).outcome).value);
}

/**
 * The operations on an existing checkout whose request names its actor: a caller, who must own the checkout, or the
 * merchant, who skips the owner check. Each operation is one service call, and `checkout(target)` returns a reusable
 * `BillingSession` handle bound to the same actor and checkout.
 */
export abstract class CheckoutClient extends ActorClient {
  /**
   * Answers a `BillingSession` handle bound to this client's actor and targeting `target` (a checkout id string or a
   * `Checkout` snapshot). Its `checkoutId` and `sessionId` can be swapped in place via `setCheckoutId` and
   * `setSessionId`.
   */
  checkout(target: string | Checkout): BillingSession {
    return deriveActor(this, new BillingSession(typeof target === 'string' ? {checkoutId: target} : target));
  }

  /**
   * Bills one line (fixed, variable, budget-only, or recurring subscription) of an authorized checkout with one
   * stateless call. Lane automatically routes recurring line items to `EmitSubscription`. Await each charge before
   * closing: Lane refuses a charge after the close with `ap2_checkout_closed`. Over the approved budget it answers
   * `reauthorization_required` with the approval URL and key to retry with.
   */
  async emitCharge(options: EmitChargeOptions): Promise<EmitChargeResult> {
    return emitCharge(await actingOf(this), options);
  }

  /**
   * Bills several lines, of one checkout or of several, with one call, and answers one result per item in the order
   * of `charges`. Each item takes the options of `emitCharge` and needs an `idempotencyKey`. The batch is not atomic:
   * Lane records each item on its own, so one item can be refused while the others record. A retry of the batch with
   * the same keys is safe: Lane records each charge at most once and answers a repeat as a duplicate.
   */
  async emitCharges(charges: readonly EmitChargesItem[]): Promise<EmitChargeResult[]> {
    return emitCharges(await actingOf(this), charges);
  }

  /**
   * Submits or adjusts variable line item prices (or a budget-only checkout's predicted total or budget ceiling) on an
   * authorized checkout without emitting a billing event.
   */
  async updatePricing(options: UpdatePricingOptions): Promise<UpdatePricingResult> {
    return updatePricing(await actingOf(this), options);
  }

  /**
   * Closes a checkout with the merchant order. A close with `proofHash` delivers. A malformed `proofHash` throws a
   * `TypeError` with `code` `invalid_request`.
   */
  async close(options: CloseCheckoutOptions): Promise<CloseCheckoutResult> {
    return closeCheckout(await actingOf(this), options);
  }

  /** Cancels a checkout and releases its hold. For a cancelled checkout, it asks the processor to release the hold again. */
  async cancel(options: CancelCheckoutOptions): Promise<CancelCheckoutResult> {
    return cancelCheckout(await actingOf(this), options);
  }

  /** Reverses or refunds a closed checkout (full or partial). */
  async reverse(options: ReverseCheckoutOptions): Promise<ReverseCheckoutResult> {
    return reverseCheckout(await actingOf(this), options);
  }

  /**
   * Attests delivery with `proofHash` on a closed checkout. A refusal throws an `Error` with `code`, and a malformed
   * `proofHash` a `TypeError` with `code` `invalid_request`.
   */
  async updateReceipt(input: UpdateReceiptInput): Promise<UpdateReceiptResult> {
    return updateReceipt(await actingOf(this), input);
  }

  /** Stops the subscription of one recurring line item on an authorized or closed checkout. */
  async cancelSubscription(options: CancelSubscriptionOptions): Promise<CancelSubscriptionResult> {
    return cancelSubscription(await actingOf(this), options);
  }

  /** Answers the checkout as it is stored now, or null when it is missing, is not the caller's, or there is no caller. */
  async getCheckout(checkoutId: string): Promise<Checkout | null> {
    return getCheckout(await actingOf(this), checkoutId);
  }
}

/**
 * Runs every operation that a caller may run, for one caller: starting a billing session, managing a `BillingSession`,
 * and the operations of `CheckoutClient`. With no authenticated caller, each operation answers
 * `ap2_caller_unauthenticated`.
 */
export class CallerClient extends CheckoutClient {
  /**
   * Starts or resumes a paid billing session for this caller. When `tool` and `args` are supplied (or customer/card
   * options are set), binds the tool contract and argument hash; when `tool` or `args` is omitted, opens or reads the
   * checkout of `sessionId` so multiple tools can bill one billing session. The answer is a handoff for the agent, a
   * `PaidCheckout` (`BillingSession`), or a refusal. Tool arguments never leave the merchant.
   */
  async startBillingSession<Args = unknown>(
    options: StartBillingSessionOptions<Args>,
  ): Promise<StartBillingSessionResult> {
    return startBillingSession(await callerOf(this), options, (fields) => deriveActor(this, new PaidCheckout(fields)));
  }

  /** Answers a unified `BillingSession` handle of this caller for a `sessionId`, `Checkout`, or `BillingSessionRef`. */
  billingSession(target: string | Checkout | BillingSessionRef): BillingSession {
    return deriveActor(this, new BillingSession(target));
  }
}

/**
 * Runs the operations of `CheckoutClient` as the merchant, with no owner check, for trusted merchant background
 * work such as a shipping webhook, and reads the mandates of a checkout. It has no operation that needs a caller.
 */
export class MerchantClient extends CheckoutClient {
  /** Answers every stored mandate of the checkout, in the order the store received them. No charge is a mandate. */
  async mandates(checkoutId: string): Promise<PersistedMandateRecord[]> {
    return listMandates((await actingOf(this)).client, checkoutId);
  }

  /**
   * Answers the mandates reachable from the checkout, their links, and in `chargeReceipts` the merchant-signed charge
   * receipts of the checkout in Lane's order; each receipt names its payment mandate in `payment_mandate_id`.
   */
  async mandateGraph(checkoutId: string): Promise<MandateGraph> {
    return mandateGraph((await actingOf(this)).client, checkoutId);
  }
}
