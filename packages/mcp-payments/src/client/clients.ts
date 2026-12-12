/**
 * @file Actor-bound checkout clients (`CheckoutClient`, `CallerClient`, `MerchantClient`) and checkout/mandate read
 * helpers (`getCheckout`, `listMandates`, `mandateGraph`).
 */

import {Checkout} from '../checkout/checkout.js';
import type {RequirePaymentOptions} from '../checkout/handoff.js';
import {ACTOR} from '../checkout/identities.js';
import type {PersistedMandateRecord} from '../mandates/mandate.js';
import {graphOf, recordOf, type MandateGraph} from '../mandates/receipts.js';
import {ActorClient, actingOf, answered, callerOf, deriveActor, type Acting, type LaneClient} from './base.js';
import {emitCharge, emitCharges, type EmitChargeOptions, type EmitChargeResult, type EmitChargesItem} from './charges.js';
import {
  updateCheckoutPricing,
  type UpdateCheckoutPricingOptions,
  type UpdateCheckoutPricingResult,
} from './pricing.js';
import {PaidCheckout, openCheckout, requirePayment, type OpenCheckoutOptions, type RequirePaymentResult} from './require-payment.js';
import {SessionCart} from './session-cart.js';
import {
  cancelCheckout,
  closeCheckout,
  reverseCheckout,
  updateCheckoutReceipt,
  type CancelCheckoutOptions,
  type CancelCheckoutResult,
  type CloseCheckoutOptions,
  type CloseCheckoutResult,
  type ReverseCheckoutOptions,
  type ReverseCheckoutResult,
  type UpdateCheckoutReceiptInput,
  type UpdateCheckoutReceiptResult,
} from './settlement.js';
import {
  cancelSubscription,
  emitSubscription,
  type CancelSubscriptionOptions,
  type CancelSubscriptionResult,
  type EmitSubscriptionOptions,
  type EmitSubscriptionResult,
} from './subscriptions.js';

/** Answers the checkout as it is stored now, or null when it is missing, is not the caller's, or there is no caller. */
export async function getCheckout(on: Acting, checkoutId: string): Promise<Checkout | null> {
  if (!on.ok) return null;
  const res = await on.client.rpc.checkout.getCheckout({checkoutId, actor: ACTOR.toProto(on.actor)});
  const {checkout} = answered(res.outcome).value;
  return checkout ? Checkout.fromProto(checkout, 'checkout') : null;
}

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
 * merchant, who skips the owner check. Each operation is one service call.
 */
export abstract class CheckoutClient extends ActorClient {
  /**
   * Bills one line of an authorized checkout with one stateless call, and holds nothing in this process. Lane orders
   * the charges of a checkout. Await each charge before the close: Lane refuses a charge after the close with
   * `ap2_checkout_closed`. Over the approved budget it answers the approval URL and the key to retry with.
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
  async updateCheckoutPricing(options: UpdateCheckoutPricingOptions): Promise<UpdateCheckoutPricingResult> {
    return updateCheckoutPricing(await actingOf(this), options);
  }

  /** Starts the subscription of one recurring line. */
  async emitSubscription(options: EmitSubscriptionOptions): Promise<EmitSubscriptionResult> {
    return emitSubscription(await actingOf(this), options);
  }

  /** Stops the subscription of one recurring line. */
  async cancelSubscription(options: CancelSubscriptionOptions): Promise<CancelSubscriptionResult> {
    return cancelSubscription(await actingOf(this), options);
  }

  /**
   * Closes a checkout with the merchant order. A close with `proofHash` delivers. A malformed `proofHash` throws a
   * `TypeError` with `code` `invalid_request`.
   */
  async closeCheckout(options: CloseCheckoutOptions): Promise<CloseCheckoutResult> {
    return closeCheckout(await actingOf(this), options);
  }

  /** Cancels a checkout and releases its hold. For a cancelled checkout, it asks the processor to release the hold again. */
  async cancelCheckout(options: CancelCheckoutOptions): Promise<CancelCheckoutResult> {
    return cancelCheckout(await actingOf(this), options);
  }

  async reverseCheckout(options: ReverseCheckoutOptions): Promise<ReverseCheckoutResult> {
    return reverseCheckout(await actingOf(this), options);
  }

  /**
   * Attests delivery with `proofHash` on a closed checkout. A refusal throws an `Error` with `code`, and a malformed
   * `proofHash` a `TypeError` with `code` `invalid_request`.
   */
  async updateCheckoutReceipt(input: UpdateCheckoutReceiptInput): Promise<UpdateCheckoutReceiptResult> {
    return updateCheckoutReceipt(await actingOf(this), input);
  }

  /** Answers the checkout as it is stored now, or null when it is missing, is not the caller's, or there is no caller. */
  async getCheckout(checkoutId: string): Promise<Checkout | null> {
    return getCheckout(await actingOf(this), checkoutId);
  }
}

/**
 * Runs every operation that a caller may run, for one caller: the paid-tool guard, the session cart and the
 * operations of `CheckoutClient`. With no authenticated caller, each operation answers `ap2_caller_unauthenticated`.
 */
export class CallerClient extends CheckoutClient {
  /**
   * The paid-tool guard. It hashes the arguments and asks Lane with one call: the answer is the handoff for the
   * agent, a `PaidCheckout`, or a refusal. The tool arguments never leave the merchant.
   *
   * A paid answer can come more than once for one approval: a retry of the cart with the open payment mandate that
   * authorized its checkout answers the same `checkoutId` and payment fields again, until the merchant closes or
   * cancels the checkout. Make the delivery of the tool idempotent for each `checkoutId`.
   */
  async requirePayment<Args = unknown>(options: RequirePaymentOptions<Args>): Promise<RequirePaymentResult> {
    return requirePayment(await callerOf(this), options, (fields) => deriveActor(this, new PaidCheckout(fields)));
  }

  /**
   * Opens or reads the checkout of the cart `cartId` of this caller and bills nothing: the answer is the handoff for the
   * agent, a `PaidCheckout`, or a refusal. Unlike `requirePayment`, it binds the tool and the hash of the arguments only
   * when the options name `tool` and `args`, so many calls can bill one session cart, and a checkout that is already
   * authorized answers from the stored authorization, with `buyer` `null`, until the merchant closes or cancels it.
   * `lane.paidTool` calls it before every handler.
   */
  async openCheckout<Args = unknown>(options: OpenCheckoutOptions<Args>): Promise<RequirePaymentResult> {
    return openCheckout(await callerOf(this), options, (fields) => deriveActor(this, new PaidCheckout(fields)));
  }

  /** Answers the session cart of this caller with the merchant-set `cartId`. */
  cart(cartId: string): SessionCart {
    return deriveActor(this, new SessionCart(cartId));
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
