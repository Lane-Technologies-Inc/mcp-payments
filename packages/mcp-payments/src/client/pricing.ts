/**
 * @file `updatePricing`, which changes the prices or the budget of an authorized checkout without a charge.
 */

import type {VariablePriceAdjustment} from '../line-items/quote.js';
import {authorizationOf, Checkout, type AuthorizationSummary} from '../checkout/checkout.js';
import {ACTOR} from '../checkout/identities.js';
import {centsFromProto} from '../lib/proto.js';
import {LanePaymentsError} from '../transport/connect.js';
import {
  checkedCents,
  reauthorizationResult,
  settled,
  statusRefused,
  type Acting,
  type ReauthorizationRequiredResult,
  type StatusRefused,
} from './base.js';

/** Options for `updatePricing` on an authorized checkout. */
export type UpdatePricingOptions = {
  /** The authorized checkout to update. */
  checkoutId: string;
  /** New prices or estimated units for variable line items. */
  lineItems?: readonly VariablePriceAdjustment[];
  /** Updated expected total in integer cents (`>= 0`) for a budget-only checkout with no line items. */
  expectedTotalCents?: number;
  /** New budget ceiling in integer cents, `>= 1`. */
  budgetCents?: number;
  /** The reason the wallet shows the buyer when reauthorization is required. */
  reason?: string;
  /** Requires fresh buyer approval even when the live mandate covers the new pricing. */
  forceApproval?: boolean;
  /** Merchant idempotency key of this update. */
  idempotencyKey?: string;
};

/** The `updated` answer of `updatePricing`. */
export type PricingUpdatedResult = {
  status: 'updated';
  checkoutId: string;
  paymentMandateId: string;
  paymentId?: string;
  /** The expected total after the update, in integer cents. */
  expectedTotalCents: number;
  /** `true` when a replacement payment mandate completed for this update, `false` when the live mandate covered it. */
  reauthorized: boolean;
  checkout: Checkout;
  authorization: AuthorizationSummary | null;
};

/** Result of `updatePricing`, discriminated by `status`. */
export type UpdatePricingResult =
  | PricingUpdatedResult
  | ReauthorizationRequiredResult
  | StatusRefused;

const PRICING_REAUTH_NEXT_STEP = {
  wallet:
    'Reauthorization is required. Call the tool of a wallet in wallets with the checkout_url, or share the approval_url of the hosted wallet, then retry the call.',
  hosted:
    'Reauthorization is required. Share the approval_url of the hosted wallet in wallets for the updated authorization, then retry the call.',
} as const;

/**
 * Changes variable line prices, the expected total of a budget-only checkout, or the budget of an authorized checkout,
 * without a charge. Answers `updated` when the live payment mandate covers the change and `forceApproval` is not set.
 * Otherwise it answers `reauthorization_required` with the wallets that can approve, or a refusal.
 */
export async function updatePricing(
  on: Acting,
  options: UpdatePricingOptions,
): Promise<UpdatePricingResult> {
  if (typeof options.checkoutId !== 'string' || options.checkoutId.trim() === '') {
    throw new TypeError('updatePricing requires a non-empty checkoutId');
  }
  const expectedTotalCents = checkedCents(options.expectedTotalCents, 'expectedTotalCents', {min: 0});
  const budgetCents = checkedCents(options.budgetCents, 'budgetCents', {min: 1});
  const lineItemPrices = (options.lineItems ?? []).map((item, i) => {
    if (typeof item.lineItemId !== 'string' || item.lineItemId.trim() === '') {
      throw Object.assign(new TypeError(`lineItems[${i}].lineItemId must be a non-empty string`), {code: 'invalid_request'});
    }
    const expectedCents = checkedCents(item.expectedCents, `lineItems[${i}].expectedCents`, {min: 0});
    return {
      lineItemId: item.lineItemId,
      ...(expectedCents !== undefined ? {expectedCents} : {}),
      ...(item.estimatedUnits !== undefined ? {estimatedUnits: item.estimatedUnits} : {}),
    };
  });
  if (!on.ok) return statusRefused(on.errorCode, on.message);

  const res = await on.client.rpc.checkout.updateCheckoutPricing({
    checkoutId: options.checkoutId,
    actor: ACTOR.toProto(on.actor),
    ...(lineItemPrices.length > 0 ? {lineItemPrices} : {}),
    ...(expectedTotalCents !== undefined ? {expectedTotalCents} : {}),
    ...(budgetCents !== undefined ? {budgetCents} : {}),
    ...(options.reason !== undefined ? {reason: options.reason} : {}),
    ...(options.forceApproval ? {forceApproval: true} : {}),
    ...(options.idempotencyKey !== undefined ? {idempotencyKey: options.idempotencyKey} : {}),
  });

  const o = settled(res.outcome);
  switch (o.case) {
    case 'refused':
      return statusRefused(o.errorCode, o.message);
    case 'updated': {
      if (!o.value.checkout) {
        throw new LanePaymentsError(502, 'UpdateCheckoutPricing updated response is missing checkout', undefined, {code: 'internal'});
      }
      return {
        status: 'updated',
        checkoutId: o.value.checkoutId,
        paymentMandateId: o.value.paymentMandateId,
        ...(o.value.paymentId ? {paymentId: o.value.paymentId} : {}),
        expectedTotalCents: centsFromProto(o.value.expectedTotalCents, 'pricing.expected_total_cents'),
        reauthorized: o.value.reauthorized,
        checkout: Checkout.fromProto(o.value.checkout, 'pricing.checkout'),
        authorization: authorizationOf(o.value.authorization),
      };
    }
    case 'reauthorizationRequired':
      return reauthorizationResult(o.value, on.client.supportedPaymentMethods, PRICING_REAUTH_NEXT_STEP, on.client.provider);
  }
}
