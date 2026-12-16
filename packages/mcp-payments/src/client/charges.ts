/**
 * @file `emitCharge` and `emitCharges`, which bill authorized checkouts (fixed, variable, budget-only, or recurring
 * subscription lines), together with their option and result types. `emitCharge` automatically derives when a line
 * item is recurring and routes to `EmitSubscription`.
 */

import {randomUUID} from 'node:crypto';
import {QuoteSnapshot} from '../line-items/quote.js';
import type {LineItem} from '../line-items/prices.js';
import {Checkout, authorizationOf, type AuthorizationSummary} from '../checkout/checkout.js';
import {ACTOR, callerToProto} from '../checkout/identities.js';
import {RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import type {SignedMandate, UnsignedMandate} from '../lib/proto.js';
import {chargeProofList, computeProofHash} from '../checkout/delivery.js';
import {chargeListAttestationMismatch, chargeReceiptMismatch, replacedChargeReceiptMismatch} from '../mandates/prepared.js';
import {CHARGE_USAGE, ChargeReceipt, DeliveryAttestationMandate, type ChargeUsageInput} from '../mandates/receipts.js';
import {
  checkPreparedMandates,
  parseUnsignedMandates,
  signMandates,
  signedMandatesToProto,
  type PreparedChecks,
} from '../signer/signing-hook.js';
import {LanePaymentsError, type ProcessorClients} from '../transport/connect.js';
import type {PaymentMethod} from '../transport/providers.js';
import {
  checkedCents,
  mandateGraph,
  okRefused,
  plainOutboundResult,
  reauthorizationResult,
  settled,
  statusRefused,
  withClientSigning,
  type Acting,
  type OkRefused,
  type ReauthorizationRequiredResult,
  type StatusRefused,
} from './base.js';
import {emitSubscriptionRpc, type SubscriptionRecordedResult} from './subscriptions.js';

/** The payload of a charge: optional line item id (omitted on budget-only checkouts), amount in integer cents, optional usage and discount, idempotency key, and the key it follows. */
type ChargeLine = {
  /** An `id` of a line item on the checkout's frozen quote; omit for budget-only checkouts without line items. */
  lineItemId?: string;
  /** Required on budget-only checkouts and unrated variable lines; omitted for fixed lines, rated variable lines with `usage`, and recurring subscription lines. */
  amountCents?: number;
  /** Structured billed usage (`quantity`, `unit`, optional window). Required when the variable line declares a structured `rate`. */
  usage?: ChargeUsageInput;
  /** Negative discount adjustment (`<= -1`) from a `DiscountLineItem` targeting an unrated variable line; computed automatically for fixed and rated variable lines. */
  discountCents?: number;
  reason?: string;
  /** Merchant-set key the processor deduplicates by. Omit it and every call generates a new key. */
  idempotencyKey?: string;
  /**
   * The `idempotencyKey` of the charge that comes before this one, so that Lane lists the charges of several replicas
   * in the merchant's order. It never waits: Lane records the charge at once, also when that charge has not arrived.
   */
  follows?: string;
  /** The evidence of the charge, `sha256:<64 lowercase hex>` from `computeProofHash`; the signed receipt carries it. */
  proofHash?: string;
  /** The tool whose call this charge bills; on a cart that binds tools to lines, a line of another tool is refused. */
  toolName?: string;
};

/** A charge on a checkout that the merchant knows: its `checkoutId`. */
export type CheckoutChargeOptions = ChargeLine & {checkoutId: string; quoteId?: never};

/** The options of `emitCharge`: the checkout, the optional line item id, the amount in integer cents (omitted for fixed, rated variable, and recurring subscription lines), the idempotency key, and the key of the charge it follows. */
export type EmitChargeOptions = CheckoutChargeOptions;

/** One item of `emitCharges`: a charge on a checkout or on the frozen quote of the caller, with a required `idempotencyKey`. */
export type EmitChargesItem = (CheckoutChargeOptions | (ChargeLine & {quoteId: string; checkoutId?: never})) & {idempotencyKey: string};

/** Recorded one-time or metered charge receipt and authorization window state returned by `emitCharge`. */
export type ChargeRecordedResult = {
  status: typeof RecordStatus.Recorded;
  kind: 'charge';
  duplicate: boolean;
  receipt: ChargeReceipt;
  subscription?: undefined;
  authorization: AuthorizationSummary | null;
  withToolOutput(output?: {
    content?: McpToolResult['content'];
    structuredContent?: Record<string, unknown>;
  }): McpToolResult;
};

/** Any recorded billing answer from `emitCharge`: either a charge receipt (`kind: 'charge'`) or a started subscription (`kind: 'subscription'`). */
export type BillingRecordedResult = ChargeRecordedResult | SubscriptionRecordedResult;

/**
 * The answer of one item of `emitCharges`, discriminated by `status` (and `kind` when `status === 'recorded'`): a merchant-signed
 * charge receipt (`kind: 'charge'`), a started recurring subscription (`kind: 'subscription'`), a reauthorization
 * challenge, or a refusal with its MCP error result.
 */
export type EmitChargeResult =
  | ChargeRecordedResult
  | SubscriptionRecordedResult
  | ReauthorizationRequiredResult
  | StatusRefused;

/** Optional cached checkout context passed by `CheckoutHandle` so `emitCharge` derives recurring lines in one RPC. */
export type EmitChargeContext = {
  readonly checkout?: Checkout | null;
  readonly onCheckout?: (checkout: Checkout) => void;
};

/** The `outcome` of one charge in `EmitChargeResponse` and in `ChargeResult`. */
type ChargeOutcome = Awaited<ReturnType<ProcessorClients['billing']['emitCharge']>>['outcome'];

const CHARGE_REAUTH_NEXT_STEP = {
  wallet:
    'Reauthorization is required. Call the tool of a wallet in wallets with the checkout_url, or share the approval_url of the hosted wallet, then retry the call.',
  hosted:
    'Reauthorization is required. Share the approval_url of the hosted wallet in wallets for a new budget, then retry the call.',
} as const;

const chargeItem = (
  actor: Extract<Acting, {ok: true}>['actor'],
  options: EmitChargeOptions | EmitChargesItem,
  idempotencyKey: string,
  clientSigning?: boolean,
  signedMandates?: readonly SignedMandate[],
) => ({
  checkoutId: options.checkoutId ?? '',
  ...(options.quoteId !== undefined ? {quoteId: options.quoteId} : {}),
  actor: ACTOR.toProto(actor),
  idempotencyKey,
  ...(options.lineItemId !== undefined ? {lineItemId: options.lineItemId} : {}),
  amountCents: checkedCents(options.amountCents, 'amountCents'),
  ...(options.usage !== undefined ? {usage: CHARGE_USAGE.toProto(CHARGE_USAGE.fromInput(options.usage))} : {}),
  ...(options.discountCents !== undefined
    ? {discountCents: checkedCents(options.discountCents, 'discountCents', {max: -1, protoField: 'discount_cents'})}
    : {}),
  reason: options.reason,
  follows: options.follows,
  ...(options.proofHash !== undefined ? {proofHash: options.proofHash} : {}),
  ...(options.toolName !== undefined ? {toolName: options.toolName} : {}),
  ...(clientSigning ? {clientSigning: true} : {}),
  ...(signedMandates?.length ? {signedMandates: signedMandatesToProto(signedMandates)} : {}),
});

function target(options: {checkoutId?: string; quoteId?: string}, rpc: string): void {
  const named = [options.checkoutId, options.quoteId].filter((v) => v !== undefined);
  if (named.length !== 1 || typeof named[0] !== 'string' || named[0].trim() === '') {
    throw new TypeError(`${rpc} needs exactly one of a non-empty checkoutId and a non-empty quoteId`);
  }
}

const receiptChecks = (
  on: Extract<Acting, {ok: true}>,
  options: EmitChargeOptions | EmitChargesItem,
  idempotencyKey: string,
  checkoutId: string,
): PreparedChecks => ({
  charge_receipt: (m) =>
    chargeReceiptMismatch(m, {
      issuers: on.client.merchant.resources.map((r) => r.href),
      checkoutId,
      lineItemId: options.lineItemId,
      idempotencyKey,
      amountCents: options.amountCents,
      usage: options.usage,
      discountCents: options.discountCents,
      reason: options.reason,
      follows: options.follows,
      proofHash: options.proofHash,
    }),
});

function itemOutcomes(rpc: string, results: readonly {outcome: ChargeOutcome}[], sent: number): ChargeOutcome[] {
  if (results.length !== sent) {
    throw new LanePaymentsError(502, `${rpc} answered ${results.length} results for ${sent} items`, undefined, {code: 'internal'});
  }
  return results.map((r) => r.outcome);
}

function chargeResult(outcome: ChargeOutcome, methods: readonly PaymentMethod[]): EmitChargeResult {
  const o = settled(outcome);
  switch (o.case) {
    case 'refused':
      return statusRefused(o.errorCode, o.message);
    case 'reauthorizationRequired':
      return reauthorizationResult(o.value, methods, CHARGE_REAUTH_NEXT_STEP);
    case 'recorded': {
      if (!o.value.chargeReceipt) {
        throw new LanePaymentsError(502, 'EmitCharge recorded response is missing charge_receipt', undefined, {code: 'internal'});
      }
      const receipt = ChargeReceipt.fromProto(o.value.chargeReceipt);
      return {
        status: RecordStatus.Recorded,
        kind: 'charge',
        duplicate: o.value.duplicate,
        receipt,
        authorization: authorizationOf(o.value.authorization),
        withToolOutput: (output) =>
          plainOutboundResult(
            {
              status: 'billing_event_recorded',
              checkout_id: receipt.checkout_id,
              ...(receipt.line_item_id !== undefined ? {line_item_id: receipt.line_item_id} : {}),
              amount_cents: receipt.amount_cents,
              ...(receipt.usage !== undefined ? {usage: receipt.usage} : {}),
              ...(receipt.discount_cents !== undefined ? {discount_cents: receipt.discount_cents} : {}),
              ...(receipt.proof_hash !== undefined ? {proof_hash: receipt.proof_hash} : {}),
            },
            output,
          ),
      };
    }
    case 'signingRequired':
      throw new LanePaymentsError(502, 'unexpected signing_required response from EmitCharge', undefined, {code: 'internal'});
  }
}

const hasChargeOnlyFields = (options: EmitChargeOptions | EmitChargesItem): boolean =>
  options.amountCents !== undefined ||
  options.usage !== undefined ||
  options.discountCents !== undefined ||
  options.follows !== undefined;

function resolveRecurringLineItemId(
  lineItems: readonly LineItem[] | undefined,
  explicitLineItemId: string | undefined,
): string | null {
  if (!lineItems?.length) return null;
  if (explicitLineItemId !== undefined) {
    return lineItems.some((l) => l.id === explicitLineItemId && l.price.type === 'recurring')
      ? explicitLineItemId
      : null;
  }
  const nonDiscount = lineItems.filter((l) => l.price.type !== 'discount');
  if (nonDiscount.length === 1 && nonDiscount[0]!.price.type === 'recurring') {
    return nonDiscount[0]!.id;
  }
  return null;
}

function recurringLineItemIdOnCheckout(
  checkout: Checkout | null | undefined,
  explicitLineItemId: string | undefined,
): string | null {
  if (!checkout) return null;
  try {
    return resolveRecurringLineItemId(checkout.cart.line_items, explicitLineItemId);
  } catch { // best-effort
    return null;
  }
}

async function fetchCheckoutSilent(on: Extract<Acting, {ok: true}>, checkoutId: string): Promise<Checkout | null> {
  try {
    const res = await on.client.rpc.checkout.getCheckout({checkoutId, actor: ACTOR.toProto(on.actor)});
    const o = settled(res.outcome);
    if (o.case !== 'read' || !o.value.checkout) return null;
    return Checkout.fromProto(o.value.checkout, 'checkout');
  } catch { // best-effort
    return null;
  }
}

async function fetchQuoteSilent(
  on: Extract<Acting, {ok: true}>,
  quoteId: string,
): Promise<QuoteSnapshot | null> {
  if (on.actor === 'merchant') return null;
  try {
    const res = await on.client.rpc.quote.getQuote({quoteId: quoteId, caller: callerToProto(on.actor)});
    const o = settled(res.outcome);
    if (o.case !== 'quote') return null;
    return QuoteSnapshot.fromProto(o.value);
  } catch { // best-effort
    return null;
  }
}

async function tryDeriveSubscription(
  on: Extract<Acting, {ok: true}>,
  options: EmitChargeOptions | EmitChargesItem,
  refusal: StatusRefused,
  context?: EmitChargeContext,
): Promise<EmitChargeResult | null> {
  if (refusal.errorCode !== 'charge_invalid' || hasChargeOnlyFields(options)) {
    return null;
  }
  const subKey = options.idempotencyKey ?? `sub_${randomUUID().replace(/-/g, '')}`;
  const mentionsRecurring = /\brecurring\b/i.test(refusal.message);
  if (options.checkoutId !== undefined) {
    if (options.lineItemId !== undefined && mentionsRecurring) {
      return emitSubscriptionRpc(on, options.checkoutId, options.lineItemId, subKey);
    }
    const fetched = await fetchCheckoutSilent(on, options.checkoutId);
    if (fetched) context?.onCheckout?.(fetched);
    const recurringLineId = recurringLineItemIdOnCheckout(fetched, options.lineItemId);
    if (recurringLineId !== null) {
      return emitSubscriptionRpc(on, options.checkoutId, recurringLineId, subKey);
    }
    return null;
  }
  if (options.quoteId !== undefined) {
    const quote = await fetchQuoteSilent(on, options.quoteId);
    if (!quote?.frozenFor) return null;
    if (options.lineItemId !== undefined && mentionsRecurring) {
      return emitSubscriptionRpc(on, quote.frozenFor, options.lineItemId, subKey);
    }
    const recurringLineId = resolveRecurringLineItemId(quote.lineItems, options.lineItemId);
    if (recurringLineId !== null) {
      return emitSubscriptionRpc(on, quote.frozenFor, recurringLineId, subKey);
    }
  }
  return null;
}

/**
 * Bills an authorized checkout (fixed line, variable line, budget-only charge, or recurring subscription line) with
 * one stateless call. When the target line item is recurring (derived from the known checkout snapshot or from a
 * processor refusal on a cold handle), `emitCharge` automatically invokes `EmitSubscription` and answers
 * `{status: 'recorded', kind: 'subscription', subscription, ...}`; otherwise it invokes `EmitCharge` and answers
 * `{status: 'recorded', kind: 'charge', receipt, ...}`. Throws `TypeError` for a blank `checkoutId`.
 */
export async function emitCharge(
  on: Acting,
  options: EmitChargeOptions,
  context?: EmitChargeContext,
): Promise<EmitChargeResult> {
  target(options, 'emitCharge');
  if (!on.ok) return statusRefused(on.errorCode, on.message);
  if (!hasChargeOnlyFields(options) && context?.checkout?.checkoutId === options.checkoutId) {
    const recurringLineId = recurringLineItemIdOnCheckout(context.checkout, options.lineItemId);
    if (recurringLineId !== null) {
      const subKey = options.idempotencyKey ?? `sub_${randomUUID().replace(/-/g, '')}`;
      return emitSubscriptionRpc(on, options.checkoutId, recurringLineId, subKey);
    }
  }
  const key = options.idempotencyKey ?? `chg_${randomUUID().replace(/-/g, '')}`;
  const {clientSigning, supportedPaymentMethods} = on.client;
  const outcome = await withClientSigning(
    on.client,
    {name: 'EmitCharge', field: 'emit_charge'},
    (signedMandates) => on.client.rpc.billing.emitCharge(chargeItem(on.actor, options, key, clientSigning, signedMandates)),
    () => receiptChecks(on, options, key, options.checkoutId),
  );
  const result = chargeResult(outcome, supportedPaymentMethods);
  if (result.status === RecordStatus.Refused) {
    const subResult = await tryDeriveSubscription(on, options, result, context);
    if (subResult) return subResult;
  }
  return result;
}

/**
 * Bills several charges with one `EmitCharges` call and answers one result per item, in the order of `charges`. Lane
 * records each item on its own, so the batch is not atomic: an item can be refused while the others record. Every
 * item carries an idempotency key, so a repeat of the same batch records each charge at most once. A blank key, or an
 * item that names both or neither of `checkoutId` and `quoteId`, throws `TypeError` before any call; an empty batch
 * answers `[]` without a call. A batch opens no checkout: an item on a quote that is not frozen is refused with
 * `quote_not_frozen`, one whose checkout is not authorized with `checkout_not_approved`, and one whose checkout is
 * closed with `checkout_closed`.
 */
export async function emitCharges(on: Acting, charges: readonly EmitChargesItem[]): Promise<EmitChargeResult[]> {
  for (const c of charges) {
    if (typeof c.idempotencyKey !== 'string' || c.idempotencyKey.trim() === '') {
      throw new TypeError('emitCharges requires a non-empty idempotencyKey on every charge');
    }
    target(c, 'emitCharges');
  }
  if (!on.ok) return charges.map(() => statusRefused(on.errorCode, on.message));
  if (charges.length === 0) return [];
  const {clientSigning, supportedPaymentMethods} = on.client;
  const res = await on.client.rpc.billing.emitCharges({
    charges: charges.map((c) => chargeItem(on.actor, c, c.idempotencyKey, clientSigning)),
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return charges.map(() => statusRefused(o.errorCode, o.message));
  const first = itemOutcomes('emit_charges', o.value.results, charges.length);
  const pending: {index: number; item: EmitChargesItem; signingRequired: Extract<ChargeOutcome, {case: 'signingRequired'}>['value']}[] = [];
  const results = new Array<EmitChargeResult>(charges.length);
  for (const [i, itemOutcome] of first.entries()) {
    if (itemOutcome.case === 'signingRequired') {
      if (!clientSigning) {
        throw new LanePaymentsError(502, 'unexpected signing_required response from EmitCharges when clientSigning is disabled', undefined, {code: 'internal'});
      }
      pending.push({index: i, item: charges[i]!, signingRequired: itemOutcome.value});
    } else {
      results[i] = chargeResult(itemOutcome, supportedPaymentMethods);
    }
  }
  const resolveBatchSubscriptions = async () => {
    for (let i = 0; i < results.length; i++) {
      const res = results[i];
      if (res?.status === RecordStatus.Refused) {
        const subResult = await tryDeriveSubscription(on, charges[i]!, res);
        if (subResult) results[i] = subResult;
      }
    }
    return results;
  };
  if (pending.length === 0) return resolveBatchSubscriptions();
  const checked = pending.map(({item, signingRequired}) => {
    const checkoutId = item.checkoutId ?? signingRequired.checkoutId;
    if (!checkoutId) throw new LanePaymentsError(502, 'EmitCharges asked to sign a charge receipt of no checkout', undefined, {code: 'internal'});
    return checkPreparedMandates('emit_charges', signingRequired, receiptChecks(on, item, item.idempotencyKey, checkoutId));
  });
  const signedItems = await Promise.all(
    pending.map(async ({item}, j) => chargeItem(on.actor, item, item.idempotencyKey, true, await signMandates(checked[j]!, on.client.signer))),
  );
  const res2 = await on.client.rpc.billing.emitCharges({charges: signedItems});
  const o2 = settled(res2.outcome);
  if (o2.case === 'refused') {
    for (const p of pending) results[p.index] = statusRefused(o2.errorCode, o2.message);
    return resolveBatchSubscriptions();
  }
  for (const [j, itemOutcome] of itemOutcomes('emit_charges', o2.value.results, pending.length).entries()) {
    results[pending[j]!.index] =
      itemOutcome.case === 'signingRequired'
        ? statusRefused('charge_invalid', 'Lane asked to sign the charge receipt of this item again after the client signed it')
        : chargeResult(itemOutcome, supportedPaymentMethods);
  }
  return resolveBatchSubscriptions();
}

const DELIVERY_TYP = 'ap2+delivery+jwt';

/** The input of `updateChargeReceipt`: the checkout, the `id` of one of its charge receipts, and the new proof hash. */
export type UpdateChargeReceiptInput = {
  checkoutId: string;
  chargeReceiptId: string;
  /** The new evidence of the charge, `sha256:<64 lowercase hex>` from `computeProofHash`. */
  proofHash: string;
};

/**
 * The answer of `updateChargeReceipt`: the receipt that now holds the evidence of the charge (the old proof hash at the
 * end of `prior_proof_hashes`), and the delivery attestation of the new charge proof list when the checkout closed with
 * one; or a refusal with its MCP error result.
 */
export type UpdateChargeReceiptResult = {ok: true; receipt: ChargeReceipt; delivery?: DeliveryAttestationMandate} | OkRefused;

/**
 * Replaces the proof hash of one recorded charge with one `UpdateChargeReceipt` call, for evidence that the merchant
 * learns after the call, for example a booking reference. Lane signs a new receipt with the same `id` and keeps the
 * old proof hash in `prior_proof_hashes`. A repeat with the current proof hash changes nothing. Throws `TypeError` for
 * a blank `checkoutId` or `chargeReceiptId`, and for a malformed `proofHash` (`code` `invalid_request`).
 */
export async function updateChargeReceipt(on: Acting, input: UpdateChargeReceiptInput): Promise<UpdateChargeReceiptResult> {
  const checkoutId = input.checkoutId?.trim();
  const chargeReceiptId = input.chargeReceiptId?.trim();
  if (!checkoutId || !chargeReceiptId) throw new TypeError('updateChargeReceipt requires a non-empty checkoutId and chargeReceiptId');
  if (!on.ok) return okRefused(on.errorCode, on.message);
  const {clientSigning} = on.client;
  const issuers = on.client.merchant.resources.map((r) => r.href);
  const receipts = clientSigning ? (await mandateGraph(on.client, checkoutId)).chargeReceipts : [];
  const replaced = receipts.find((r) => r.id === chargeReceiptId)?.proof_hash;
  const listHash = computeProofHash(
    chargeProofList(receipts.map((r) => (r.id === chargeReceiptId ? {id: r.id, proof_hash: input.proofHash} : r))),
  );
  const o = settled(
    await withClientSigning(
      on.client,
      {name: 'UpdateChargeReceipt', field: 'update_charge_receipt'},
      (signedMandates) =>
        on.client.rpc.billing.updateChargeReceipt({
          checkoutId,
          actor: ACTOR.toProto(on.actor),
          chargeReceiptId,
          proofHash: input.proofHash,
          ...(clientSigning ? {clientSigning: true} : {}),
          ...(signedMandates?.length ? {signedMandates: signedMandatesToProto(signedMandates)} : {}),
        }),
      (prepared) => ({
        charge_receipt: (m) =>
          replacedChargeReceiptMismatch(m, {issuers, checkoutId, chargeReceiptId, proofHash: input.proofHash, ...(replaced !== undefined ? {replaced} : {})}),
        ...(prepared.mandates.some((m) => m.jwtType === DELIVERY_TYP)
          ? {delivery_attestation: (m: UnsignedMandate) => chargeListAttestationMismatch(m, {issuers, checkoutId, proofHash: listHash})}
          : {}),
      }),
    ),
  );
  if (o.case === 'refused') return okRefused(o.errorCode, o.message);
  if (!o.value.chargeReceipt) {
    throw new LanePaymentsError(502, 'UpdateChargeReceipt updated response is missing charge_receipt', undefined, {code: 'internal'});
  }
  const delivery = o.value.delivery?.deliveryAttestationJws;
  return {ok: true, receipt: ChargeReceipt.fromProto(o.value.chargeReceipt), ...(delivery ? {delivery: DeliveryAttestationMandate.fromJws(delivery)} : {})};
}
