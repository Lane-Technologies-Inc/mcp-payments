/**
 * @file Settlement operations (`closeCheckout`, `cancelCheckout`, `updateCheckoutReceipt`) and their option and result
 * types.
 */

import {Checkout} from '../checkout/checkout.js';
import {ACTOR} from '../checkout/identities.js';
import type {McpToolResult} from '../lib/common.js';
import {unixSecondsFromInstant, type Instant} from '../lib/instant.js';
import {
  BuyerCheckoutStatus,
  centsFromProto,
  centsToProto,
  closeStatusCodec,
  instantFromProto,
  jsonObject,
  reversalStatusCodec,
  type Ap2ErrorCode,
  type ReversalStatus,
} from '../lib/proto.js';
import type {ReceiptMetadata} from '../mandates/mandate.js';
import {deliveryAttestationMismatch, orderConfirmationMismatch} from '../mandates/prepared.js';
import {
  DeliveryAttestationMandate,
  PaymentReceiptMandate,
  flatMetadata,
  orderLineTotalFromProto,
  type OrderLineTotal,
} from '../mandates/receipts.js';
import {checkPreparedMandates, signMandates, signedMandatesToProto} from '../signer/signing-hook.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {answered, ap2ErrorResult, plainOutboundResult, settled, type Acting} from './base.js';

/**
 * The options of `closeCheckout`. `proofHash` makes the close a delivery. `content` and `structuredContent` are the
 * tool output that the client puts in the result.
 */
export type CloseCheckoutOptions = {
  checkoutId: string;
  /** The merchant's order id. A repeat with the same `orderId` answers the stored result; another `orderId` is refused. */
  orderId: string;
  /**
   * The proof of delivery, `sha256:<64 lowercase hex>`, as `computeProofHash` computes it from evidence that the
   * merchant keeps: the bytes of the delivered file, the tool output, a carrier tracking number, a booking or
   * confirmation reference, or an execution log. Absent, the close does not deliver.
   */
  proofHash?: string;
  metadata?: ReceiptMetadata;
  customerId?: string;
  /**
   * The `idempotencyKey` of the last charge of this checkout. On a merchant store, Lane refuses the close with
   * `store_conflict` until the receipt of that charge is recorded on this checkout: send that charge with its own key
   * first, then repeat the close. Lane's managed store cannot verify it, and refuses a close that names it with
   * `ap2_charge_invalid`; await the charge and close without `follows`.
   */
  follows?: string;
  content?: McpToolResult['content'];
  structuredContent?: Record<string, unknown>;
};

/** The options of `cancelCheckout`. `content` replaces the text of the result. */
export type CancelCheckoutOptions = {
  checkoutId: string;
  reason?: string;
  content?: McpToolResult['content'];
};

/**
 * The input of `updateCheckoutReceipt`: the checkout and the proof hash of the delivery, as
 * `computeProofHash` computes it, with optional metadata and customer id.
 */
export type UpdateCheckoutReceiptInput = {
  checkoutId: string;
  customerId?: string;
  proofHash: string;
  metadata?: ReceiptMetadata;
};

/**
 * The answer of `closeCheckout`: the closed checkout, its itemized settlement rollup and optional processor-signed
 * final settlement receipt, and the MCP result for the agent, or a refusal with its MCP error result.
 */
export type CloseCheckoutResult =
  | {
      ok: true;
      checkout: Checkout;
      /** Final settled net total across all cart lines, in integer cents, when reported by the close. */
      finalTotalCents?: number;
      /** Per-line settled rollup tying variable charges, fixed lines, and discounts to `CartMandate.products`. */
      lineTotals?: readonly OrderLineTotal[];
      /** Canonical `sha256:<64 hex>` digest over `finalTotalCents` and `lineTotals`. */
      chargesHash?: string;
      /** Processor-signed final settlement `PaymentReceiptMandate` (`funds_settled`), when returned by the processor. */
      settlementReceipt?: PaymentReceiptMandate;
      result: McpToolResult;
    }
  | {
      ok: false;
      errorCode: Ap2ErrorCode;
      message: string;
      response: McpToolResult;
    };

/**
 * The answer of `cancelCheckout`: the cancelled checkout and the MCP result for the agent, or a refusal with
 * its MCP error result.
 */
export type CancelCheckoutResult =
  | {
      ok: true;
      checkout: Checkout;
      result: McpToolResult;
    }
  | {
      ok: false;
      errorCode: Ap2ErrorCode;
      message: string;
      response: McpToolResult;
    };

/**
 * The answer of `updateCheckoutReceipt`: the signed delivery attestation, the MCP result, and the customer id
 * when the answer names one.
 */
export type UpdateCheckoutReceiptResult = {
  customerId?: string;
  payload: DeliveryAttestationMandate;
  result: McpToolResult;
};

/** The options of `reverseCheckout`: the closed checkout to refund or reverse, an optional partial amount, idempotency key, and reason. */
export type ReverseCheckoutOptions = {
  checkoutId: string;
  idempotencyKey?: string;
  amountCents?: number;
  reason?: string;
  content?: McpToolResult['content'];
};

/** The answer of `reverseCheckout`: the recorded reversal details and MCP result, or a refusal with its MCP error result. */
export type ReverseCheckoutResult =
  | {
      ok: true;
      reversalId: string;
      checkoutId: string;
      orderId: string;
      status: ReversalStatus;
      reversedAmountCents: number;
      paymentId?: string;
      reason?: string;
      reversedAt: Instant;
      duplicate: boolean;
      checkout: Checkout;
      result: McpToolResult;
    }
  | {
      ok: false;
      errorCode: Ap2ErrorCode;
      message: string;
      response: McpToolResult;
    };

function closeRefusal(errorCode: Ap2ErrorCode, message: string): CloseCheckoutResult {
  return {ok: false, errorCode, message, response: ap2ErrorResult(errorCode, message)};
}

/**
 * Closes a checkout with one `CloseCheckout` call. The merchant awaits each of its `emitCharge` calls before it
 * closes: Lane refuses a charge that arrives after the close with `ap2_checkout_closed`. A close with `proofHash`
 * delivers. A malformed `proofHash` throws a `TypeError` with `code` `invalid_request`.
 */
export async function closeCheckout(on: Acting, options: CloseCheckoutOptions): Promise<CloseCheckoutResult> {
  const orderId = options.orderId?.trim();
  if (!orderId) throw new TypeError('closeCheckout requires a non-empty orderId');
  if (!on.ok) return closeRefusal(on.errorCode, on.message);
  const baseRequest = {
    checkoutId: options.checkoutId,
    actor: ACTOR.toProto(on.actor),
    orderId,
    proofHash: options.proofHash,
    ...(options.metadata ? {metadata: jsonObject(options.metadata, 'metadata')} : {}),
    customerId: options.customerId,
    follows: options.follows,
    ...(on.client.clientSigning ? {clientSigning: true} : {}),
  };
  let res = await on.client.rpc.checkout.closeCheckout(baseRequest);
  let o = settled(res.outcome);
  if (o.case === 'signingRequired') {
    if (!on.client.clientSigning) {
      throw new LaneManagedApiError(502, 'unexpected signing_required response from CloseCheckout when clientSigning is disabled', undefined, {code: 'internal'});
    }
    const call = {
      issuers: on.client.merchant.resources.map((r) => r.href),
      checkoutId: options.checkoutId,
      orderId,
      metadata: options.metadata,
    };
    const {proofHash} = options;
    const prepared = checkPreparedMandates('close_checkout', o.value, {
      order_confirmation: (m) => orderConfirmationMismatch(m, {...call, proofHash}),
      ...(proofHash ? {delivery_attestation: (m) => deliveryAttestationMismatch(m, {...call, proofHash})} : {}),
    });
    const signedMandates = await signMandates(prepared, on.client.signer);
    res = await on.client.rpc.checkout.closeCheckout({
      ...baseRequest,
      signedMandates: signedMandatesToProto(signedMandates),
    });
    o = settled(res.outcome);
    if (o.case === 'signingRequired') {
      throw new LaneManagedApiError(502, 'unexpected second signing_required response from CloseCheckout', undefined, {code: 'internal'});
    }
  }
  if (o.case === 'refused') return closeRefusal(o.errorCode, o.message);
  const c = o.value;
  if (!c.checkout) {
    throw new LaneManagedApiError(502, 'CloseCheckout closed response is missing checkout', undefined, {code: 'internal'});
  }
  const checkout = Checkout.fromProto(c.checkout, 'checkout');
  const finalTotalCents = c.finalTotalCents !== undefined ? centsFromProto(c.finalTotalCents, 'final_total_cents') : undefined;
  const lineTotals = c.lineTotals.length > 0 || finalTotalCents !== undefined ? c.lineTotals.map((l, i) => orderLineTotalFromProto(l, `line_totals[${i}]`)) : undefined;
  const chargesHash = c.chargesHash;
  const settlementReceiptJws = c.paymentReceiptJws ?? checkout.order?.settlementReceiptJws;
  const settlementReceipt = settlementReceiptJws ? PaymentReceiptMandate.fromJws(settlementReceiptJws) : undefined;
  return {
    ok: true,
    checkout,
    ...(finalTotalCents !== undefined ? {finalTotalCents} : {}),
    ...(lineTotals !== undefined ? {lineTotals} : {}),
    ...(chargesHash !== undefined ? {chargesHash} : {}),
    ...(settlementReceipt !== undefined ? {settlementReceipt} : {}),
    result: plainOutboundResult(
      {
        status: closeStatusCodec.fromProto(c.status, 'status'),
        order_id: c.orderId,
        checkout_id: c.checkoutId,
        cart_hash: c.cartHash,
        payment_mandate_id: c.paymentMandateId,
        ...(c.paymentId ? {payment_id: c.paymentId} : {}),
        ...(c.customerId ? {customer_id: c.customerId} : {}),
        iat: unixSecondsFromInstant(instantFromProto(c.confirmedAt, 'confirmed_at')),
        ...(c.proofHash ? {proof_hash: c.proofHash} : {}),
        ...(c.metadata ? {metadata: flatMetadata(c.metadata, 'metadata')} : {}),
        ...(finalTotalCents !== undefined ? {final_total_cents: finalTotalCents} : {}),
        ...(lineTotals !== undefined ? {line_totals: lineTotals} : {}),
        ...(chargesHash !== undefined ? {charges_hash: chargesHash} : {}),
      },
      {
        ...(options.content ? {content: options.content} : {}),
        ...(options.structuredContent ? {structuredContent: options.structuredContent} : {}),
      },
    ),
  };
}

/** Cancels a checkout with one `CancelCheckout` call. */
export async function cancelCheckout(on: Acting, options: CancelCheckoutOptions): Promise<CancelCheckoutResult> {
  const fail = (errorCode: Ap2ErrorCode, message: string): CancelCheckoutResult => ({
    ok: false,
    errorCode,
    message,
    response: ap2ErrorResult(errorCode, message),
  });
  if (!on.ok) return fail(on.errorCode, on.message);
  const res = await on.client.rpc.checkout.cancelCheckout({checkoutId: options.checkoutId, actor: ACTOR.toProto(on.actor), reason: options.reason});
  const o = settled(res.outcome);
  if (o.case === 'refused') return fail(o.errorCode, o.message);
  const c = o.value;
  if (!c.checkout) {
    throw new LaneManagedApiError(502, 'CancelCheckout cancelled response is missing checkout', undefined, {code: 'internal'});
  }
  const checkout = Checkout.fromProto(c.checkout, 'checkout');
  return {
    ok: true,
    checkout,
    result: plainOutboundResult(
      {
        status: BuyerCheckoutStatus.Cancelled,
        checkout_id: c.checkoutId,
        ...(c.paymentId ? {payment_id: c.paymentId} : {}),
        ...(c.reason ? {reason: c.reason} : {}),
      },
      options.content ? {content: options.content} : undefined,
    ),
  };
}

/**
 * Attests delivery with `proofHash` on a closed checkout in one `UpdateCheckoutReceipt` call. A refusal throws an
 * `Error` with `code`, and a malformed `proofHash` a `TypeError` with `code` `invalid_request`.
 */
export async function updateCheckoutReceipt(on: Acting, input: UpdateCheckoutReceiptInput): Promise<UpdateCheckoutReceiptResult> {
  const checkoutId = input.checkoutId?.trim();
  if (!checkoutId) {
    throw new TypeError('updateCheckoutReceipt requires a non-empty checkoutId');
  }
  if (!on.ok) throw Object.assign(new Error(`${on.errorCode}: ${on.message}`), {code: on.errorCode});
  const baseRequest = {
    checkoutId,
    actor: ACTOR.toProto(on.actor),
    proofHash: input.proofHash,
    ...(input.metadata ? {metadata: jsonObject(input.metadata, 'metadata')} : {}),
    customerId: input.customerId,
    ...(on.client.clientSigning ? {clientSigning: true} : {}),
  };
  let res = await on.client.rpc.checkout.updateCheckoutReceipt(baseRequest);
  let ans = answered(res.outcome);
  if (ans.case === 'signingRequired') {
    if (!on.client.clientSigning) {
      throw new LaneManagedApiError(502, 'unexpected signing_required response from UpdateCheckoutReceipt when clientSigning is disabled', undefined, {code: 'internal'});
    }
    const issuers = on.client.merchant.resources.map((r) => r.href);
    const prepared = checkPreparedMandates('update_checkout_receipt', ans.value, {
      delivery_attestation: (m) => deliveryAttestationMismatch(m, {issuers, checkoutId, proofHash: input.proofHash, metadata: input.metadata}),
    });
    const signedMandates = await signMandates(prepared, on.client.signer);
    res = await on.client.rpc.checkout.updateCheckoutReceipt({
      ...baseRequest,
      signedMandates: signedMandatesToProto(signedMandates),
    });
    ans = answered(res.outcome);
    if (ans.case === 'signingRequired') {
      throw new LaneManagedApiError(502, 'unexpected second signing_required response from UpdateCheckoutReceipt', undefined, {code: 'internal'});
    }
  }
  const d = ans.value;
  const metadata = d.metadata && flatMetadata(d.metadata, 'metadata');
  return {
    ...(d.customerId ? {customerId: d.customerId} : {}),
    payload: DeliveryAttestationMandate.fromJws(d.deliveryAttestationJws),
    result: plainOutboundResult({
      status: 'delivered',
      order_id: d.orderId,
      checkout_id: d.checkoutId,
      cart_hash: d.cartHash,
      ...(d.customerId ? {customer_id: d.customerId} : {}),
      iat: unixSecondsFromInstant(instantFromProto(d.deliveredAt, 'delivered_at')),
      proof_hash: d.proofHash,
      ...(metadata ? {metadata} : {}),
    }),
  };
}

/** Reverses or refunds a closed checkout with one `ReverseCheckout` call. */
export async function reverseCheckout(on: Acting, options: ReverseCheckoutOptions): Promise<ReverseCheckoutResult> {
  const checkoutId = options.checkoutId?.trim();
  if (!checkoutId) throw new TypeError('reverseCheckout requires a non-empty checkoutId');
  const fail = (errorCode: Ap2ErrorCode, message: string): ReverseCheckoutResult => ({
    ok: false,
    errorCode,
    message,
    response: ap2ErrorResult(errorCode, message),
  });
  if (!on.ok) return fail(on.errorCode, on.message);
  const res = await on.client.rpc.checkout.reverseCheckout({
    checkoutId,
    actor: ACTOR.toProto(on.actor),
    ...(options.idempotencyKey !== undefined ? {idempotencyKey: options.idempotencyKey} : {}),
    ...(options.amountCents !== undefined ? {amountCents: centsToProto(options.amountCents, 'amount_cents')} : {}),
    ...(options.reason !== undefined ? {reason: options.reason} : {}),
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return fail(o.errorCode, o.message);
  const r = o.value;
  if (!r.checkout) {
    throw new LaneManagedApiError(502, 'ReverseCheckout reversed response is missing checkout', undefined, {code: 'internal'});
  }
  const checkout = Checkout.fromProto(r.checkout, 'checkout');
  const status = reversalStatusCodec.fromProto(r.status, 'reversed.status');
  const reversedAmountCents = centsFromProto(r.reversedAmountCents, 'reversed.reversed_amount_cents');
  const reversedAt = instantFromProto(r.reversedAt, 'reversed.reversed_at');
  return {
    ok: true,
    reversalId: r.reversalId,
    checkoutId: r.checkoutId,
    orderId: r.orderId,
    status,
    reversedAmountCents,
    ...(r.paymentId !== undefined ? {paymentId: r.paymentId} : {}),
    ...(r.reason !== undefined ? {reason: r.reason} : {}),
    reversedAt,
    duplicate: r.duplicate,
    checkout,
    result: plainOutboundResult(
      {
        status,
        reversal_id: r.reversalId,
        checkout_id: r.checkoutId,
        order_id: r.orderId,
        reversed_amount_cents: reversedAmountCents,
        ...(r.paymentId !== undefined ? {payment_id: r.paymentId} : {}),
        ...(r.reason !== undefined ? {reason: r.reason} : {}),
        reversed_at: reversedAt,
      },
      options.content ? {content: options.content} : undefined,
    ),
  };
}
