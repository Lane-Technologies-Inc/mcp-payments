/**
 * @file The clients that act on checkouts for one actor: a caller, or the merchant.
 */

import type {Checkout} from '../checkout/checkout.js';
import type {PersistedMandateRecord} from '../mandates/mandate.js';
import {recordOf, type MandateGraph} from '../mandates/receipts.js';
import {ActorClient, actingOf, answered, deriveActor, mandateGraph, type LaneClient} from './base.js';
import {
  emitCharge,
  emitCharges,
  updateChargeReceipt,
  type BillingRecordedResult,
  type EmitChargeOptions,
  type EmitChargeResult,
  type EmitChargesItem,
  type UpdateChargeReceiptInput,
  type UpdateChargeReceiptResult,
} from './charges.js';
import {updatePricing, type PricingUpdatedResult, type UpdatePricingOptions} from './pricing.js';
import {Quote, getCheckout, recorded, updated, type QuoteTarget} from './quote.js';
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

async function listMandates(client: LaneClient, checkoutId: string): Promise<PersistedMandateRecord[]> {
  const res = await client.rpc.checkout.listCheckoutMandates({checkoutId});
  return answered(res.outcome).value.mandates.map((m, i) => recordOf(m, `mandates[${i}]`));
}

/**
 * The operations on an existing checkout for one actor: a caller, who must own the checkout, or the merchant, who skips
 * the owner check.
 */
abstract class CheckoutClient extends ActorClient {
  /**
   * Bills one line of an authorized checkout, or an amount of a budget-only one, and answers the recorded charge. A
   * recurring line starts its subscription. Await each charge before the close: Lane refuses a later one with
   * `checkout_closed`. A refusal or a reauthorization throws `PaymentNotAdmitted`. The `outcome` of a reauthorization
   * holds the `checkoutUrl` and the `idempotencyKey` to retry with.
   */
  async emitCharge(options: EmitChargeOptions): Promise<BillingRecordedResult> {
    return recorded(await emitCharge(await actingOf(this), options));
  }

  /**
   * Bills several lines, of one checkout or of several, with one call, and answers one result per item in the order
   * of `charges`. Each item takes the options of `emitCharge` and needs an `idempotencyKey`. Lane records each item on
   * its own, so one can be refused while the others record. A retry with the same keys records each charge at most
   * once and answers a repeat as a duplicate.
   */
  async emitCharges(charges: readonly EmitChargesItem[]): Promise<EmitChargeResult[]> {
    return emitCharges(await actingOf(this), charges);
  }

  /**
   * Changes variable line prices, the expected total of a budget-only checkout, or the budget of an authorized
   * checkout, without a charge. A reauthorization or a refusal throws `PaymentNotAdmitted`.
   */
  async updatePricing(options: UpdatePricingOptions): Promise<PricingUpdatedResult> {
    return updated(await updatePricing(await actingOf(this), options));
  }

  /**
   * Closes a checkout with the merchant order. A close with `proofHash` delivers. A malformed `proofHash` throws a
   * `TypeError` with `code` `invalid_request`.
   */
  async close(options: CloseCheckoutOptions): Promise<CloseCheckoutResult> {
    return closeCheckout(await actingOf(this), options);
  }

  /** Cancels a checkout and releases its hold. On a cancelled checkout, it asks the processor to release it again. */
  async cancel(options: CancelCheckoutOptions): Promise<CancelCheckoutResult> {
    return cancelCheckout(await actingOf(this), options);
  }

  /** Reverses or refunds a closed checkout, in full or in part. */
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

  /**
   * Replaces the proof hash of one recorded charge, for evidence that the merchant learns after the call. The new
   * receipt keeps the old one in `prior_proof_hashes`.
   */
  async updateChargeReceipt(input: UpdateChargeReceiptInput): Promise<UpdateChargeReceiptResult> {
    return updateChargeReceipt(await actingOf(this), input);
  }

  /** Stops the subscription of one recurring line item on an authorized or closed checkout. */
  async cancelSubscription(options: CancelSubscriptionOptions): Promise<CancelSubscriptionResult> {
    return cancelSubscription(await actingOf(this), options);
  }

  /** Answers the stored checkout, or null when it is missing, is not the caller's, or there is no caller. */
  async getCheckout(checkoutId: string): Promise<Checkout | null> {
    return getCheckout(await actingOf(this), checkoutId);
  }
}

/**
 * The client of one caller: the `Quote` handles of its quotes and the operations on its checkouts. With no
 * authenticated caller, a checkout read answers null and every other operation is refused with
 * `caller_unauthenticated`.
 */
export class CallerClient extends CheckoutClient {
  /** Answers the `Quote` handle of this caller for a `quoteId`, a `Checkout` or a `QuoteRef`. */
  quote(target: QuoteTarget): Quote {
    return deriveActor(this, new Quote(target));
  }
}

/**
 * Runs the operations of `CheckoutClient` as the merchant, with no owner check, for background work such as a
 * shipping webhook. It also reads a checkout's mandates. It has no operation that needs a caller.
 */
export class MerchantClient extends CheckoutClient {
  /** Answers every stored mandate of the checkout, in the order the store received them. No charge is a mandate. */
  async mandates(checkoutId: string): Promise<PersistedMandateRecord[]> {
    return listMandates((await actingOf(this)).client, checkoutId);
  }

  /**
   * Answers the mandates reachable from the checkout and their links. `chargeReceipts` holds the checkout's
   * merchant-signed charge receipts in Lane's order, each naming its payment mandate in `payment_mandate_id`.
   */
  async mandateGraph(checkoutId: string): Promise<MandateGraph> {
    return mandateGraph((await actingOf(this)).client, checkoutId);
  }
}
