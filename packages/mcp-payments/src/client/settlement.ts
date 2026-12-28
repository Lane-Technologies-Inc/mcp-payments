/**
 * @file Closes, cancels and reverses a checkout, and attests its delivery.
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
  type ReversalStatus,
} from '../lib/proto.js';
import type {ReceiptMetadata} from '../mandates/mandate.js';
import {chargeProofList, computeProofHash} from '../checkout/delivery.js';
import {deliveryAttestationMismatch, orderConfirmationMismatch} from '../mandates/prepared.js';
import {
  DeliveryAttestationMandate,
  type PaymentReceiptMandate,
  flatMetadata,
  orderLineTotalFromProto,
  type OrderLineTotal,
} from '../mandates/receipts.js';
import {signedMandatesToProto} from '../signer/signing-hook.js';
import {LanePaymentsError} from '../transport/connect.js';
import type {WebhookReversalReceipt} from '../webhooks/verify-webhook.js';
import {
  answered,
  mandateGraph,
  okRefused,
  plainOutboundResult,
  settled,
  verifyProcessorPaymentReceipt,
  withClientSigning,
  type Acting,
  type OkRefused,
} from './base.js';

/**
 * The options of `closeCheckout`. `proofHash` makes the close a delivery. `content` and `structuredContent` are the
 * tool output that the client puts in the result.
 */
export type CloseCheckoutOptions = {
  checkoutId: string;
  /** The merchant's order id. A repeat with the same id answers the stored result. Another id is refused. */
  orderId: string;
  /**
   * The proof of delivery, `sha256:<64 lowercase hex>`, that `computeProofHash` computes from evidence the merchant
   * keeps, such as the delivered file, the tool output, a tracking number, a booking reference or an execution log.
   * Without it, the close attests the proof hashes of the charges, and does not deliver when no charge has one.
   */
  proofHash?: string;
  metadata?: ReceiptMetadata;
  customerId?: string;
  /**
   * The `idempotencyKey` of the last charge of this checkout. Lane refuses the close with `store_conflict` until that
   * charge is recorded on this checkout: send the charge with its own key first, then repeat the close.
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

/** The input of `updateReceipt`. `computeProofHash` computes `proofHash` from the delivery. */
export type UpdateReceiptInput = {
  checkoutId: string;
  customerId?: string;
  proofHash: string;
  metadata?: ReceiptMetadata;
};

/** The answer of `closeCheckout`: the closed checkout and the MCP result, or a refusal with its MCP error result. */
export type CloseCheckoutResult =
  | {
      ok: true;
      checkout: Checkout;
      /** Final net total across all cart lines, in integer cents, when the close reports it. */
      finalTotalCents?: number;
      /** Sales tax that Lane calculated, in integer cents. Absent when Lane calculated none. */
      taxCents?: number;
      /** What the close charged, tax included, in integer cents; 0 when the capture was refused. A pending capture can still fail: the settlement webhook has the final answer. */
      chargedTotalCents?: number;
      /** Settled totals of each `CartMandate.line_items` line, with its charges and discounts. */
      lineTotals?: readonly OrderLineTotal[];
      /** Canonical `sha256:<64 hex>` digest over `finalTotalCents` and `lineTotals`. */
      chargesHash?: string;
      /** The processor-signed `funds_settled` receipt, when the processor returns one. */
      settlementReceipt?: PaymentReceiptMandate;
      result: McpToolResult;
    }
  | OkRefused;

/** The answer of `cancelCheckout`: the cancelled checkout and MCP result, or a refusal with its MCP error result. */
export type CancelCheckoutResult = {ok: true; checkout: Checkout; result: McpToolResult} | OkRefused;

/** The answer of `updateReceipt`. `payload` is the signed delivery attestation. */
export type UpdateReceiptResult = {
  customerId?: string;
  payload: DeliveryAttestationMandate;
  result: McpToolResult;
};

/** The options of `reverseCheckout`. `amountCents` makes the reversal partial. */
export type ReverseCheckoutOptions = {
  checkoutId: string;
  idempotencyKey?: string;
  amountCents?: number;
  reason?: string;
  content?: McpToolResult['content'];
};

/** The answer of `reverseCheckout`: the recorded reversal and MCP result, or a refusal with its MCP error result. */
export type ReverseCheckoutResult =
  | ({
      ok: true;
      checkout: Checkout;
      result: McpToolResult;
    } & WebhookReversalReceipt)
  | OkRefused;

/** A `CheckoutReversed` answer in wire form. Webhook settlement reversals decode it too. */
type ReversedWire = {
  readonly reversalId: string;
  readonly checkoutId: string;
  readonly orderId: string;
  readonly status: number;
  readonly reversedAmountCents: bigint;
  readonly paymentId?: string;
  readonly reason?: string;
  readonly reversedAt?: Parameters<typeof instantFromProto>[0];
  readonly duplicate: boolean;
};

/** Decodes the reversal receipt fields from a `ReverseCheckout` answer. */
export function reversalReceiptFromProto(r: ReversedWire): WebhookReversalReceipt {
  return {
    reversalId: r.reversalId,
    checkoutId: r.checkoutId,
    orderId: r.orderId,
    status: reversalStatusCodec.fromProto(r.status, 'reversed.status') as ReversalStatus,
    reversedAmountCents: centsFromProto(r.reversedAmountCents, 'reversed.reversed_amount_cents'),
    ...(r.paymentId !== undefined ? {paymentId: r.paymentId} : {}),
    ...(r.reason !== undefined ? {reason: r.reason} : {}),
    reversedAt: instantFromProto(r.reversedAt, 'reversed.reversed_at') as Instant,
    duplicate: r.duplicate,
  };
}

/**
 * Closes a checkout. Await each `emitCharge` call first, because Lane refuses a later charge with `checkout_closed`. A
 * close with `proofHash` delivers. A malformed `proofHash` throws a `TypeError` with `code` `invalid_request`.
 */
export async function closeCheckout(on: Acting, options: CloseCheckoutOptions): Promise<CloseCheckoutResult> {
  const orderId = options.orderId?.trim();
  if (!orderId) throw new TypeError('closeCheckout requires a non-empty orderId');
  if (!on.ok) return okRefused(on.errorCode, on.message);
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
  const call = {
    issuers: on.client.merchant.resources.map((r) => r.href),
    checkoutId: options.checkoutId,
    orderId,
    metadata: options.metadata,
  };
  const proofHashForClose = async (): Promise<string | undefined> => {
    if (options.proofHash) return options.proofHash;
    if (!on.client.clientSigning) return undefined;
    const list = chargeProofList((await mandateGraph(on.client, options.checkoutId)).chargeReceipts);
    return list.length > 0 ? await computeProofHash(list) : undefined;
  };
  const initialProofHash = await proofHashForClose();
  let round = 0;
  const o = settled(
    await withClientSigning(
      on.client,
      {name: 'CloseCheckout', field: 'close_checkout', maxRounds: 5},
      (signedMandates) =>
        on.client.rpc.checkout.closeCheckout({
          ...baseRequest,
          ...(signedMandates ? {signedMandates: signedMandatesToProto(signedMandates)} : {}),
        }),
      async () => {
        const proofHash = round++ === 0 ? initialProofHash : await proofHashForClose();
        return {
          order_confirmation: (m) => orderConfirmationMismatch(m, {...call, proofHash}),
          ...(proofHash ? {delivery_attestation: (m) => deliveryAttestationMismatch(m, {...call, proofHash})} : {}),
        };
      },
    ),
  );
  if (o.case === 'refused') return okRefused(o.errorCode, o.message);
  const c = o.value;
  if (!c.checkout) {
    throw new LanePaymentsError(502, 'CloseCheckout closed response is missing checkout', undefined, {code: 'internal'});
  }
  const checkout = Checkout.fromProto(c.checkout, 'checkout');
  if (c.checkoutId !== options.checkoutId || checkout.checkoutId !== options.checkoutId) {
    throw new LanePaymentsError(502, 'CloseCheckout closed response checkout_id does not match requested checkout', undefined, {code: 'internal'});
  }
  if (c.orderId !== orderId) {
    throw new LanePaymentsError(502, 'CloseCheckout closed response order_id does not match requested order', undefined, {code: 'internal'});
  }
  const cart = checkout.cartMandateJws ? checkout.cart : undefined;
  if (cart && c.cartHash && c.cartHash !== cart.cart_hash) {
    throw new LanePaymentsError(502, 'CloseCheckout closed response cart_hash does not match checkout cart_hash', undefined, {code: 'internal'});
  }
  const finalTotalCents = c.finalTotalCents !== undefined ? centsFromProto(c.finalTotalCents, 'final_total_cents') : undefined;
  const lineTotals =
    c.lineTotals.length > 0 || finalTotalCents !== undefined
      ? c.lineTotals.map((l, i) => orderLineTotalFromProto(l, `line_totals[${i}]`))
      : undefined;
  const chargesHash = c.chargesHash;
  const settlementReceiptJws = c.paymentReceiptJws ?? checkout.order?.settlementReceiptJws;
  let settlementReceipt: PaymentReceiptMandate | undefined;
  if (settlementReceiptJws) {
    if (!cart) {
      throw new LanePaymentsError(502, 'CloseCheckout closed response is missing cart_mandate_jws for settlement receipt verification', undefined, {code: 'internal'});
    }
    settlementReceipt = await verifyProcessorPaymentReceipt(on.client, settlementReceiptJws, {audience: cart.iss});
    if (settlementReceipt.payment_method_details.cart_hash !== cart.cart_hash) {
      throw new LanePaymentsError(502, 'CloseCheckout settlement receipt cart_hash does not match checkout cart_hash', undefined, {code: 'internal'});
    }
    if (
      settlementReceipt.payment_method_details.checkout_id !== undefined &&
      settlementReceipt.payment_method_details.checkout_id !== options.checkoutId
    ) {
      throw new LanePaymentsError(502, 'CloseCheckout settlement receipt checkout_id does not match requested checkout', undefined, {code: 'internal'});
    }
    if (
      settlementReceipt.payment_method_details.order_id !== undefined &&
      settlementReceipt.payment_method_details.order_id !== orderId
    ) {
      throw new LanePaymentsError(502, 'CloseCheckout settlement receipt order_id does not match requested order', undefined, {code: 'internal'});
    }
    if (c.paymentMandateId && settlementReceipt.payment_mandate_id !== c.paymentMandateId) {
      throw new LanePaymentsError(502, 'CloseCheckout settlement receipt payment_mandate_id does not match checkout mandate', undefined, {code: 'internal'});
    }
  }
  const {taxCents, chargedTotalCents} = checkout.order ?? {};
  return {
    ok: true,
    checkout,
    ...(finalTotalCents !== undefined ? {finalTotalCents} : {}),
    ...(taxCents !== undefined ? {taxCents} : {}),
    ...(chargedTotalCents !== undefined ? {chargedTotalCents} : {}),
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
        ...(taxCents !== undefined ? {tax_cents: taxCents} : {}),
        ...(chargedTotalCents !== undefined ? {charged_total_cents: chargedTotalCents} : {}),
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
  if (!on.ok) return okRefused(on.errorCode, on.message);
  const res = await on.client.rpc.checkout.cancelCheckout({checkoutId: options.checkoutId, actor: ACTOR.toProto(on.actor), reason: options.reason});
  const o = settled(res.outcome);
  if (o.case === 'refused') return okRefused(o.errorCode, o.message);
  const c = o.value;
  if (!c.checkout) {
    throw new LanePaymentsError(502, 'CancelCheckout cancelled response is missing checkout', undefined, {code: 'internal'});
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
export async function updateReceipt(on: Acting, input: UpdateReceiptInput): Promise<UpdateReceiptResult> {
  const checkoutId = input.checkoutId?.trim();
  if (!checkoutId) {
    throw new TypeError('updateReceipt requires a non-empty checkoutId');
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
  const issuers = on.client.merchant.resources.map((r) => r.href);
  const d = answered(
    await withClientSigning(
      on.client,
      {name: 'UpdateCheckoutReceipt', field: 'update_checkout_receipt'},
      (signedMandates) =>
        on.client.rpc.checkout.updateCheckoutReceipt({
          ...baseRequest,
          ...(signedMandates ? {signedMandates: signedMandatesToProto(signedMandates)} : {}),
        }),
      () => ({
        delivery_attestation: (m) =>
          deliveryAttestationMismatch(m, {issuers, checkoutId, proofHash: input.proofHash, metadata: input.metadata}),
      }),
    ),
  ).value;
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
  if (!on.ok) return okRefused(on.errorCode, on.message);
  const res = await on.client.rpc.checkout.reverseCheckout({
    checkoutId,
    actor: ACTOR.toProto(on.actor),
    ...(options.idempotencyKey !== undefined ? {idempotencyKey: options.idempotencyKey} : {}),
    ...(options.amountCents !== undefined ? {amountCents: centsToProto(options.amountCents, 'amount_cents')} : {}),
    ...(options.reason !== undefined ? {reason: options.reason} : {}),
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return okRefused(o.errorCode, o.message);
  const r = o.value;
  if (!r.checkout) {
    throw new LanePaymentsError(502, 'ReverseCheckout reversed response is missing checkout', undefined, {code: 'internal'});
  }
  const checkout = Checkout.fromProto(r.checkout, 'checkout');
  const receipt = reversalReceiptFromProto(r);
  return {
    ok: true,
    ...receipt,
    checkout,
    result: plainOutboundResult(
      {
        status: receipt.status,
        reversal_id: receipt.reversalId,
        checkout_id: receipt.checkoutId,
        order_id: receipt.orderId,
        reversed_amount_cents: receipt.reversedAmountCents,
        ...(receipt.paymentId !== undefined ? {payment_id: receipt.paymentId} : {}),
        ...(receipt.reason !== undefined ? {reason: receipt.reason} : {}),
        reversed_at: receipt.reversedAt,
      },
      options.content ? {content: options.content} : undefined,
    ),
  };
}
