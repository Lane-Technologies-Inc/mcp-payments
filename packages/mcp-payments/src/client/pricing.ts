/**
 * @file `updateCheckoutPricing`, which submits or adjusts variable line item prices (or a budget-only checkout's
 * predicted total or budget ceiling) on an authorized checkout without emitting a billing event. The processor updates
 * its internal authorization silently when the live payment mandate covers the updated pricing, or returns a
 * wallet/card reauthorization handoff when buyer approval is required.
 */

import type {VariablePriceAdjustment} from '../catalog/cart.js';
import {authorizationOf, Checkout, type AuthorizationSummary} from '../checkout/checkout.js';
import {methodOf, type SupportedPaymentMethodDescriptor} from '../checkout/handoff.js';
import {ACTOR} from '../checkout/identities.js';
import {RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import {centsFromProto, centsToProto, type Ap2ErrorCode} from '../lib/proto.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {ap2ErrorResult, assertWalletPaymentMethods, plainOutboundResult, settled, type Acting} from './base.js';

/** Options for `updateCheckoutPricing` on an authorized checkout. */
export type UpdateCheckoutPricingOptions = {
  /** Authorized checkout identifier to update. */
  checkoutId: string;
  /** Submissions or adjustments to variable line item prices or estimated units (for checkouts with line items). */
  lineItems?: readonly VariablePriceAdjustment[];
  /** Updated expected total in integer cents (`>= 0`) for a budget-only checkout with no line items. */
  predictedBudgetCents?: number;
  /** Optional new total budget ceiling in integer cents (`>= 1`). */
  budgetCents?: number;
  /** Optional buyer-facing reason displayed by the wallet when buyer reauthorization is required. */
  reason?: string;
  /** When `true`, requires fresh buyer wallet or card approval even if the current live mandate covers the updated pricing. */
  forceApproval?: boolean;
  /** Optional merchant idempotency key for deduplicating this pricing update. */
  idempotencyKey?: string;
};

/** Accepted outcome of `updateCheckoutPricing` (under the existing live mandate or a completed replacement mandate). */
export type CheckoutPricingUpdatedResult = {
  status: 'updated';
  checkoutId: string;
  paymentMandateId: string;
  paymentId?: string;
  /** Updated predicted total of the checkout in integer cents. */
  predictedBudgetCents: number;
  /** `true` when a replacement buyer payment mandate completed for this update; `false` when the existing live mandate covered it. */
  reauthorized: boolean;
  checkout: Checkout;
  authorization: AuthorizationSummary | null;
};

/** Result of `updateCheckoutPricing`, discriminated by `status`. */
export type UpdateCheckoutPricingResult =
  | CheckoutPricingUpdatedResult
  | {
      status: typeof RecordStatus.ReauthorizationRequired;
      checkoutId: string;
      idempotencyKey: string;
      reauthorizationId?: string;
      approvalUrl: URL;
      requestedBudgetCents?: number;
      predictedBudgetCents?: number;
      reason?: string;
      supportedPaymentMethods: readonly SupportedPaymentMethodDescriptor[];
      authorization: AuthorizationSummary | null;
      response: McpToolResult;
    }
  | {
      status: typeof RecordStatus.Refused;
      errorCode: Ap2ErrorCode;
      message: string;
      response: McpToolResult;
    };

function checkedCents(value: number | undefined, field: string, min: number): bigint | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < min) {
    throw Object.assign(new TypeError(`${field} must be an integer >= ${min}; got ${String(value)}`), {code: 'invalid_request'});
  }
  return centsToProto(value, field);
}

const refused = (errorCode: Ap2ErrorCode, message: string): UpdateCheckoutPricingResult => ({
  status: RecordStatus.Refused,
  errorCode,
  message,
  response: ap2ErrorResult(errorCode, message),
});

/**
 * Submits or adjusts variable line item prices (or a budget-only checkout's predicted total or budget ceiling) on an
 * authorized checkout without emitting a billing event. When the live payment mandate covers the updated pricing and
 * `forceApproval` is not set, the processor handles any internal authorization refresh transparently and answers
 * `'updated'`; otherwise it returns `'reauthorization_required'` with wallet MCP tools and `approvalUrl`.
 */
export async function updateCheckoutPricing(
  on: Acting,
  options: UpdateCheckoutPricingOptions,
): Promise<UpdateCheckoutPricingResult> {
  if (typeof options.checkoutId !== 'string' || options.checkoutId.trim() === '') {
    throw new TypeError('updateCheckoutPricing requires a non-empty checkoutId');
  }
  const predictedBudgetCents = checkedCents(options.predictedBudgetCents, 'predictedBudgetCents', 0);
  const budgetCents = checkedCents(options.budgetCents, 'budgetCents', 1);
  const lineItemPrices = (options.lineItems ?? []).map((item, i) => {
    if (typeof item.lineItemId !== 'string' || item.lineItemId.trim() === '') {
      throw Object.assign(new TypeError(`lineItems[${i}].lineItemId must be a non-empty string`), {code: 'invalid_request'});
    }
    const quoteCents = checkedCents(item.quoteCents, `lineItems[${i}].quoteCents`, 0);
    return {
      lineItemId: item.lineItemId,
      ...(quoteCents !== undefined ? {quoteCents} : {}),
      ...(item.estimatedUnits !== undefined ? {estimatedUnits: item.estimatedUnits} : {}),
    };
  });
  if (!on.ok) return refused(on.errorCode, on.message);

  const res = await on.client.rpc.checkout.updateCheckoutPricing({
    checkoutId: options.checkoutId,
    actor: ACTOR.toProto(on.actor),
    ...(lineItemPrices.length > 0 ? {lineItemPrices} : {}),
    ...(predictedBudgetCents !== undefined ? {predictedBudgetCents} : {}),
    ...(budgetCents !== undefined ? {budgetCents} : {}),
    ...(options.reason !== undefined ? {reason: options.reason} : {}),
    ...(options.forceApproval ? {forceApproval: true} : {}),
    ...(options.idempotencyKey !== undefined ? {idempotencyKey: options.idempotencyKey} : {}),
  });

  const o = settled(res.outcome);
  switch (o.case) {
    case 'refused':
      return refused(o.errorCode, o.message);
    case 'updated': {
      if (!o.value.checkout) {
        throw new LaneManagedApiError(502, 'UpdateCheckoutPricing updated response is missing checkout', undefined, {code: 'internal'});
      }
      return {
        status: 'updated',
        checkoutId: o.value.checkoutId,
        paymentMandateId: o.value.paymentMandateId,
        ...(o.value.paymentId ? {paymentId: o.value.paymentId} : {}),
        predictedBudgetCents: centsFromProto(o.value.predictedBudgetCents, 'pricing.predicted_budget_cents'),
        reauthorized: o.value.reauthorized,
        checkout: Checkout.fromProto(o.value.checkout, 'pricing.checkout'),
        authorization: authorizationOf(o.value.authorization),
      };
    }
    case 'reauthorizationRequired': {
      const approvalUrl = new URL(o.value.approvalUrl);
      const supportedPaymentMethods = o.value.supportedPaymentMethods.map((m, i) =>
        methodOf(m, `reauthorization_required.supported_payment_methods[${i}]`),
      );
      assertWalletPaymentMethods(supportedPaymentMethods, on.client.wallets);
      const budget =
        o.value.requestedBudgetCents !== undefined
          ? centsFromProto(o.value.requestedBudgetCents, 'reauthorization_required.requested_budget_cents')
          : undefined;
      const predicted =
        o.value.predictedBudgetCents !== undefined
          ? centsFromProto(o.value.predictedBudgetCents, 'reauthorization_required.predicted_budget_cents')
          : undefined;
      return {
        status: RecordStatus.ReauthorizationRequired,
        checkoutId: o.value.checkoutId,
        idempotencyKey: o.value.idempotencyKey,
        ...(o.value.reauthorizationId ? {reauthorizationId: o.value.reauthorizationId} : {}),
        approvalUrl,
        ...(budget !== undefined ? {requestedBudgetCents: budget} : {}),
        ...(predicted !== undefined ? {predictedBudgetCents: predicted} : {}),
        ...(o.value.reason ? {reason: o.value.reason} : {}),
        supportedPaymentMethods,
        authorization: authorizationOf(o.value.authorization),
        response: plainOutboundResult({
          status: RecordStatus.ReauthorizationRequired,
          checkout_id: o.value.checkoutId,
          ...(o.value.reauthorizationId ? {reauthorization_id: o.value.reauthorizationId} : {}),
          approval_url: approvalUrl.href,
          ...(budget !== undefined ? {requested_budget_cents: budget} : {}),
          ...(predicted !== undefined ? {predicted_budget_cents: predicted} : {}),
          ...(o.value.reason ? {reason: o.value.reason} : {}),
          ...(supportedPaymentMethods.length > 0 ? {supported_payment_methods: supportedPaymentMethods} : {}),
          next_step:
            supportedPaymentMethods.some((m) => m.method === 'wallet')
              ? 'Reauthorization is required. Invoke the wallet tool in supported_payment_methods or ask the user to approve at approval_url, then retry the call.'
              : 'Reauthorization is required. Ask the user to approve the updated authorization at approval_url, then retry the call.',
        }),
      };
    }
  }
}
