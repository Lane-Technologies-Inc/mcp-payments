/**
 * @file `emitCharge` and `emitCharges`, which bill authorized checkouts (fixed, variable, budget-only, or recurring
 * subscription lines) and open the checkout of a billing session that no buyer approved, together with their option
 * and result types. `emitCharge` automatically derives when a line item is recurring and routes to `EmitSubscription`.
 */

import {randomUUID} from 'node:crypto';
import {BillingSessionSnapshot} from '../line-items/cart.js';
import type {LineItem} from '../line-items/prices.js';
import {lineFields, type LineItemInput} from '../line-items/line-items.js';
import {Checkout, authorizationOf, type AuthorizationSummary} from '../checkout/checkout.js';
import type {CheckoutHandoffPayload} from '../checkout/handoff.js';
import {ACTOR, callerToProto} from '../checkout/identities.js';
import {HandoffStatus, RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import {buyerFieldCodec, type BuyerField, type SignedMandate} from '../lib/proto.js';
import {chargeReceiptMismatch} from '../mandates/prepared.js';
import {CHARGE_USAGE, ChargeReceipt, type ChargeUsageInput} from '../mandates/receipts.js';
import {
  checkPreparedMandates,
  parseUnsignedMandates,
  signMandates,
  signedMandatesToProto,
  type PreparedChecks,
} from '../signer/signing-hook.js';
import {LaneManagedApiError, type ProcessorClients} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import {
  argsHash,
  callLines,
  cartCheckFor,
  checkedCents,
  handoffOf,
  plainOutboundResult,
  reauthorizationResult,
  settled,
  statusRefused,
  withClientSigning,
  type Acting,
  type ReauthorizationRequiredResult,
  type StatusRefused,
} from './base.js';
import {emitSubscriptionRpc, type SubscriptionRecordedResult} from './subscriptions.js';

/** The payload of a charge: optional line item id (omitted on budget-only checkouts), amount in integer cents, optional usage and discount, idempotency key, and the key it follows. */
type ChargeLine = {
  /** An `id` of a line item on the checkout's frozen billing session; omit for budget-only checkouts without line items. */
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
};

/** A charge on a checkout that the merchant knows: its `checkoutId`. */
export type CheckoutChargeOptions = ChargeLine & {checkoutId: string; sessionId?: never};

/**
 * A charge on the merchant-set `sessionId` of the caller, in place of a `checkoutId`. When no buyer approved the
 * billing session, the charge opens its checkout and answers the handoff; it binds the billing session and its budget
 * always, and the tool, the hash of the arguments and the tool contract hash only when the call names `tool` and
 * `args`. Without them, a later charge with other arguments bills the same checkout.
 */
export type SessionChargeOptions<Args = unknown> = ChargeLine & {
  sessionId: string;
  checkoutId?: never;
  /** The tool that a checkout opened by this charge binds, with its registered contract hash. */
  tool?: string;
  /** The tool arguments whose hash a checkout opened by this charge binds; they never leave the merchant. */
  args?: Args;
  /** The line items of a billing session that holds no lines of its own. */
  lineItems?: readonly LineItemInput[];
  /** Explicit budget ceiling in integer cents (required when opening a budget-only checkout without `lineItems` or `BillingSession` lines). */
  budgetCents?: number;
  /** Optional initial predicted total in integer cents when opening a budget-only checkout. */
  predictedBudgetCents?: number;
  /** Optional buyer-facing summary when opening a checkout. */
  description?: string;
  requiredBuyerFields?: readonly BuyerField[];
  /**
   * True for a new purchase on a billing session whose checkout is closed or cancelled, or can no longer be approved:
   * Lane opens a new checkout, which needs a new approval. Without it, Lane refuses such a session with
   * `ap2_checkout_closed`.
   */
  reopenClosedSession?: boolean;
};

/**
 * The options of `emitCharge`: exactly one of `checkoutId` and `sessionId`, the optional line item id, the amount in
 * integer cents (omitted for fixed, rated variable, and recurring subscription lines), the idempotency key, and the
 * key of the charge it follows.
 */
export type EmitChargeOptions<Args = unknown> = CheckoutChargeOptions | SessionChargeOptions<Args>;

/** One item of `emitCharges`: a charge on a checkout or on a billing session with a required `idempotencyKey`. A batch opens no checkout. */
export type EmitChargesItem = (CheckoutChargeOptions | (ChargeLine & {sessionId: string; checkoutId?: never})) & {idempotencyKey: string};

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
 * The answer of `emitCharge`, discriminated by `status` (and `kind` when `status === 'recorded'`): a merchant-signed
 * charge receipt (`kind: 'charge'`), a started recurring subscription (`kind: 'subscription'`), a reauthorization
 * challenge, a `payment_required` handoff when opening an unapproved billing session, or a refusal with its MCP error
 * result.
 */
export type EmitChargeResult =
  | ChargeRecordedResult
  | SubscriptionRecordedResult
  | ReauthorizationRequiredResult
  | {
      status: typeof HandoffStatus.PaymentRequired;
      handoff: CheckoutHandoffPayload;
      response: McpToolResult;
    }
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
    'Reauthorization is required. Invoke the wallet tool in supported_payment_methods or ask the user to approve at approval_url, then retry the call.',
  hosted:
    'Reauthorization is required. Ask the user to approve a new budget at approval_url, then retry the call.',
} as const;

const chargeItem = (
  actor: Extract<Acting, {ok: true}>['actor'],
  options: EmitChargeOptions | EmitChargesItem,
  idempotencyKey: string,
  clientSigning?: boolean,
  signedMandates?: readonly SignedMandate[],
) => ({
  checkoutId: options.checkoutId ?? '',
  ...(options.sessionId !== undefined ? {cartId: options.sessionId} : {}),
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
  ...(clientSigning ? {clientSigning: true} : {}),
  ...(signedMandates?.length ? {signedMandates: signedMandatesToProto(signedMandates)} : {}),
});

function target(options: {checkoutId?: string; sessionId?: string}, rpc: string): void {
  const named = [options.checkoutId, options.sessionId].filter((v) => v !== undefined);
  if (named.length !== 1 || typeof named[0] !== 'string' || named[0].trim() === '') {
    throw new TypeError(`${rpc} needs exactly one of a non-empty checkoutId and a non-empty sessionId`);
  }
}

const opening = (on: Extract<Acting, {ok: true}>, options: SessionChargeOptions) => ({
  ...(on.client.explicitResource ? {resource: on.client.merchant.resource.href} : {}),
  ...(options.tool !== undefined ? {tool: options.tool, contractHash: on.client.toolContracts.get(options.tool) ?? undefined} : {}),
  ...(options.args !== undefined ? {argsHash: argsHash(options.args)} : {}),
  ...(options.lineItems?.length ? {lineItems: options.lineItems.map(lineFields)} : {}),
  ...(options.budgetCents !== undefined ? {budgetCents: checkedCents(options.budgetCents, 'budgetCents')} : {}),
  ...(options.predictedBudgetCents !== undefined
    ? {predictedBudgetCents: checkedCents(options.predictedBudgetCents, 'predictedBudgetCents')}
    : {}),
  ...(options.description !== undefined ? {description: options.description} : {}),
  ...(options.requiredBuyerFields?.length
    ? {requiredBuyerFields: options.requiredBuyerFields.map((f) => buyerFieldCodec.toProto(f, 'required_buyer_fields'))}
    : {}),
  ...(options.reopenClosedSession ? {reopenClosedCart: true} : {}),
});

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
    }),
});

function itemOutcomes(rpc: string, results: readonly {outcome: ChargeOutcome}[], sent: number): ChargeOutcome[] {
  if (results.length !== sent) {
    throw new LaneManagedApiError(502, `${rpc} answered ${results.length} results for ${sent} items`, undefined, {code: 'internal'});
  }
  return results.map((r) => r.outcome);
}

function chargeResult(
  outcome: ChargeOutcome,
  wallets: readonly Provider[],
  handoff?: (o: Extract<ChargeOutcome, {case: 'paymentRequired'}>['value']) => EmitChargeResult,
): EmitChargeResult {
  const o = settled(outcome);
  switch (o.case) {
    case 'paymentRequired':
      if (!handoff) throw new LaneManagedApiError(502, 'unexpected payment_required response to a charge on a checkout', undefined, {code: 'internal'});
      return handoff(o.value);
    case 'refused':
      return statusRefused(o.errorCode, o.message);
    case 'reauthorizationRequired':
      return reauthorizationResult(o.value, wallets, CHARGE_REAUTH_NEXT_STEP);
    case 'recorded': {
      if (!o.value.chargeReceipt) {
        throw new LaneManagedApiError(502, 'EmitCharge recorded response is missing charge_receipt', undefined, {code: 'internal'});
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
            },
            output,
          ),
      };
    }
    case 'signingRequired':
      throw new LaneManagedApiError(502, 'unexpected signing_required response from EmitCharge', undefined, {code: 'internal'});
  }
}

const SIGNING_ROUNDS = 2;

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

async function fetchSessionSilent(
  on: Extract<Acting, {ok: true}>,
  sessionId: string,
): Promise<BillingSessionSnapshot | null> {
  if (on.actor === 'merchant') return null;
  try {
    const res = await on.client.rpc.cart.getCart({cartId: sessionId, caller: callerToProto(on.actor)});
    const o = settled(res.outcome);
    if (o.case !== 'cart') return null;
    return BillingSessionSnapshot.fromProto(o.value);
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
  if (refusal.errorCode !== 'ap2_charge_invalid' || hasChargeOnlyFields(options)) {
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
  if (options.sessionId !== undefined) {
    const session = await fetchSessionSilent(on, options.sessionId);
    if (!session?.frozenFor) return null;
    if (options.lineItemId !== undefined && mentionsRecurring) {
      return emitSubscriptionRpc(on, session.frozenFor, options.lineItemId, subKey);
    }
    const inlineLines = 'lineItems' in options ? callLines(options) : undefined;
    const inlineRecurringId = inlineLines
      ? options.lineItemId !== undefined
        ? inlineLines.some((l) => l.lineItemId === options.lineItemId && l.price?.type === 'recurring')
          ? options.lineItemId
          : null
        : inlineLines.filter((l) => l.price?.type !== 'discount').length === 1 &&
            inlineLines.filter((l) => l.price?.type !== 'discount')[0]!.price?.type === 'recurring'
          ? (inlineLines.filter((l) => l.price?.type !== 'discount')[0]!.lineItemId ?? null)
          : null
      : null;
    const recurringLineId = inlineRecurringId ?? resolveRecurringLineItemId(session.lineItems, options.lineItemId);
    if (recurringLineId !== null) {
      return emitSubscriptionRpc(on, session.frozenFor, recurringLineId, subKey);
    }
  }
  return null;
}

/**
 * Bills an authorized checkout (fixed line, variable line, budget-only charge, or recurring subscription line) with
 * one stateless call. When the target line item is recurring (derived from the known checkout snapshot or from a
 * processor refusal on a cold handle), `emitCharge` automatically invokes `EmitSubscription` and answers
 * `{status: 'recorded', kind: 'subscription', subscription, ...}`; otherwise it invokes `EmitCharge` and answers
 * `{status: 'recorded', kind: 'charge', receipt, ...}`.
 *
 * A charge on a `sessionId` of the caller opens the checkout of a billing session that no buyer approved and answers
 * `payment_required` with the handoff. Throws `TypeError` when the options name both or neither of `checkoutId` and
 * `sessionId`.
 */
export async function emitCharge(
  on: Acting,
  options: EmitChargeOptions,
  context?: EmitChargeContext,
): Promise<EmitChargeResult> {
  target(options, 'emitCharge');
  if (!on.ok) return statusRefused(on.errorCode, on.message);
  if (options.sessionId !== undefined && on.actor === 'merchant') {
    return statusRefused(
      'ap2_caller_unauthenticated',
      `billing session "${options.sessionId}" belongs to one caller: charge it on lane.as(caller) or lane.fromContext(ctx)`,
    );
  }
  if (
    !hasChargeOnlyFields(options) &&
    options.checkoutId !== undefined &&
    context?.checkout?.checkoutId === options.checkoutId
  ) {
    const recurringLineId = recurringLineItemIdOnCheckout(context.checkout, options.lineItemId);
    if (recurringLineId !== null) {
      const subKey = options.idempotencyKey ?? `sub_${randomUUID().replace(/-/g, '')}`;
      return emitSubscriptionRpc(on, options.checkoutId, recurringLineId, subKey);
    }
  }
  const key = options.idempotencyKey ?? `chg_${randomUUID().replace(/-/g, '')}`;
  const {clientSigning, merchant, wallets} = on.client;
  const session = options.sessionId !== undefined ? options : null;
  const open = session ? opening(on, session) : undefined;
  const lines = session ? callLines(session) : undefined;
  const checks = (checkoutId: string): PreparedChecks => ({
    ...receiptChecks(on, options, key, checkoutId),
    ...(session && open && on.actor !== 'merchant'
      ? {
          cart: cartCheckFor(on.client, {
            resource: merchant.resource.href,
            sub: on.actor.sub,
            ...(open.tool !== undefined ? {tool: open.tool} : {}),
            ...(open.argsHash !== undefined ? {argsHash: open.argsHash} : {}),
            ...(open.contractHash !== undefined ? {contractHash: open.contractHash} : {}),
            ...(lines ? {lines} : {}),
            ...(session.budgetCents !== undefined ? {budgetCents: session.budgetCents} : {}),
            ...(session.predictedBudgetCents !== undefined ? {predictedBudgetCents: session.predictedBudgetCents} : {}),
            ...(session.description !== undefined ? {description: session.description} : {}),
            ...(session.requiredBuyerFields ? {requiredBuyerFields: session.requiredBuyerFields} : {}),
            cartExtensions: undefined,
          }),
        }
      : {}),
  });
  const outcome = await withClientSigning(
    on.client,
    {name: 'EmitCharge', field: 'emit_charge', maxRounds: SIGNING_ROUNDS},
    (signedMandates) => on.client.rpc.billing.emitCharge({...chargeItem(on.actor, options, key, clientSigning, signedMandates), ...open}),
    (prepared) => {
      const checkoutId = options.checkoutId ?? prepared.checkoutId;
      if (!checkoutId) throw new LaneManagedApiError(502, 'EmitCharge asked to sign a mandate of no checkout', undefined, {code: 'internal'});
      const kinds = new Set<string>(parseUnsignedMandates(prepared.mandates, 'emit_charge.signing_required').map((m) => m.kind));
      return Object.fromEntries(Object.entries(checks(checkoutId)).filter(([kind]) => kinds.has(kind)));
    },
  );
  const result = chargeResult(outcome, wallets, (p) => {
    const handoff = handoffOf(p, session?.args ?? null, wallets);
    return {status: HandoffStatus.PaymentRequired, handoff, response: plainOutboundResult(handoff)};
  });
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
 * item that names both or neither of `checkoutId` and `sessionId`, throws `TypeError` before any call; an empty batch
 * answers `[]` without a call. A batch opens no checkout: an item on a billing session with no authorized checkout is
 * refused with `ap2_mandate_missing`, or `ap2_checkout_closed` when its checkout is closed.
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
  const {clientSigning, wallets} = on.client;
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
        throw new LaneManagedApiError(502, 'unexpected signing_required response from EmitCharges when clientSigning is disabled', undefined, {code: 'internal'});
      }
      pending.push({index: i, item: charges[i]!, signingRequired: itemOutcome.value});
    } else {
      results[i] = chargeResult(itemOutcome, wallets);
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
    if (!checkoutId) throw new LaneManagedApiError(502, 'EmitCharges asked to sign a charge receipt of no checkout', undefined, {code: 'internal'});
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
        ? statusRefused('ap2_charge_invalid', 'Lane asked to sign the charge receipt of this item again after the client signed it')
        : chargeResult(itemOutcome, wallets);
  }
  return resolveBatchSubscriptions();
}
