/**
 * @file `emitCharge` and `emitCharges`, which bill authorized checkouts (line-item or budget-only) and wait for the
 * answer, and open the checkout of a cart that no buyer approved, together with their option and result types.
 */

import {randomUUID} from 'node:crypto';
import {lineFields, type LineItemInput} from '../catalog/products.js';
import {authorizationOf, type AuthorizationSummary} from '../checkout/checkout.js';
import {methodOf, type CheckoutHandoffPayload, type SupportedPaymentMethodDescriptor} from '../checkout/handoff.js';
import {ACTOR} from '../checkout/identities.js';
import {HandoffStatus, RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import {
  buyerFieldCodec,
  centsFromProto,
  centsToProto,
  type Ap2ErrorCode,
  type BuyerField,
  type SignedMandate,
} from '../lib/proto.js';
import {chargeReceiptMismatch} from '../mandates/prepared.js';
import {CHARGE_USAGE, ChargeReceipt, type ChargeUsageInput} from '../mandates/receipts.js';
import {checkPreparedMandates, parseUnsignedMandates, signMandates, signedMandatesToProto, type PreparedChecks} from '../signer/signing-hook.js';
import {LaneManagedApiError, type ProcessorClients} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import {
  ap2ErrorResult,
  argsHash,
  assertWalletPaymentMethods,
  callLines,
  cartCheck,
  handoffOf,
  plainOutboundResult,
  settled,
  type Acting,
} from './base.js';

/** The payload of a charge: optional line item id (omitted on budget-only checkouts), amount in integer cents, optional usage and discount, idempotency key, and the key it follows. */
type ChargeLine = {
  /** An `id` of a line item on the checkout's frozen cart; omit for budget-only checkouts without line items. */
  lineItemId?: string;
  /** Required on budget-only checkouts and unrated variable lines; computed automatically for fixed lines and rated variable lines with `usage`. */
  amountCents?: number;
  /** Structured billed usage (`quantity`, `unit`, optional window). Required when the variable line declares a structured `rate`. */
  usage?: ChargeUsageInput;
  /** Negative discount adjustment (`<= -1`) from a `DiscountProduct` targeting an unrated variable line; computed automatically for fixed and rated variable lines. */
  discountCents?: number;
  reason?: string;
  /** Merchant-set key the processor deduplicates by. Omit it and every call is a new charge. */
  idempotencyKey?: string;
  /**
   * The `idempotencyKey` of the charge that comes before this one, so that Lane lists the charges of several replicas
   * in the merchant's order. It never waits: Lane records the charge at once, also when that charge has not arrived.
   */
  follows?: string;
};

/** A charge on a checkout that the merchant knows: its `checkoutId`. */
export type CheckoutChargeOptions = ChargeLine & {checkoutId: string; cartId?: never};

/**
 * A charge on the merchant-set `cartId` of the caller, in place of a `checkoutId`. When no buyer approved the cart, the
 * charge opens its checkout and answers the handoff; it binds the cart and its budget always, and the tool, the hash of
 * the arguments and the tool contract hash only when the call names `tool` and `args`. Without them, a later charge
 * with other arguments bills the same checkout.
 */
export type CartChargeOptions<Args = unknown> = ChargeLine & {
  cartId: string;
  checkoutId?: never;
  /** The tool that a checkout opened by this charge binds, with its registered contract hash. */
  tool?: string;
  /** The tool arguments whose hash a checkout opened by this charge binds; they never leave the merchant. */
  args?: Args;
  /** The line items of a cart that holds no lines of its own. */
  lineItems?: readonly LineItemInput[];
  /** Explicit budget ceiling in integer cents (required when opening a budget-only checkout without `lineItems` or `SessionCart` lines). */
  budgetCents?: number;
  /** Optional initial predicted total in integer cents when opening a budget-only checkout. */
  predictedBudgetCents?: number;
  /** Optional buyer-facing summary when opening a checkout. */
  description?: string;
  requiredBuyerFields?: readonly BuyerField[];
  /**
   * True for a new purchase on a cart whose checkout is closed or cancelled, or can no longer be approved: Lane opens a
   * new checkout, which needs a new approval. Without it, Lane refuses such a cart with `ap2_checkout_closed`.
   */
  reopenClosedCart?: boolean;
};

/**
 * The options of `emitCharge`: exactly one of `checkoutId` and `cartId`, the optional line item id, the amount in
 * integer cents, the idempotency key, and the key of the charge it follows.
 */
export type EmitChargeOptions<Args = unknown> = CheckoutChargeOptions | CartChargeOptions<Args>;

/** One item of `emitCharges`: a charge on a checkout or on a cart with a required `idempotencyKey`. A batch opens no checkout. */
export type EmitChargesItem = (CheckoutChargeOptions | (ChargeLine & {cartId: string; checkoutId?: never})) & {idempotencyKey: string};

/**
 * The answer of `emitCharge`, discriminated by `status`: the merchant-signed charge receipt (its `id` and `jws`; for a
 * repeat of the key, the receipt of the first charge), a reauthorization with the approval URL, supported wallet/card
 * payment methods and the key to retry with, or a refusal with its MCP error result. A recorded charge and a
 * reauthorization carry `authorization`, the admission state of the window at the time of the answer (for a repeat
 * too), or `null` when the processor reports none. A charge on a cart that no buyer approved answers `payment_required`
 * with the handoff for the agent, the same payload that `requirePayment` answers, and records nothing.
 */
export type EmitChargeResult =
  | {
      status: typeof RecordStatus.Recorded;
      duplicate: boolean;
      receipt: ChargeReceipt;
      authorization: AuthorizationSummary | null;
      withToolOutput(output?: {
        content?: McpToolResult['content'];
        structuredContent?: Record<string, unknown>;
      }): McpToolResult;
    }
  | {
      status: typeof RecordStatus.ReauthorizationRequired;
      /** The key the SDK sent; retry with it after the buyer approves and the charge records once. */
      idempotencyKey: string;
      /** Processor-issued identifier for this reauthorization challenge, when provided. */
      reauthorizationId?: string;
      approvalUrl: URL;
      /** Budget ceiling requested for the replacement mandate, in integer cents, when reported. */
      requestedBudgetCents?: number;
      /** Predicted total in integer cents that triggered reauthorization, when reported. */
      predictedBudgetCents?: number;
      /** Merchant- or processor-supplied reason for the reauthorization, when reported. */
      reason?: string;
      /** Wallet MCP tools and hosted approval methods the agent or user can invoke to complete reauthorization. */
      supportedPaymentMethods: readonly SupportedPaymentMethodDescriptor[];
      /** The window that refused the charge; the charge recorded nothing, so no amount changed. */
      authorization: AuthorizationSummary | null;
      response: McpToolResult;
    }
  | {
      status: typeof HandoffStatus.PaymentRequired;
      handoff: CheckoutHandoffPayload;
      response: McpToolResult;
    }
  | {
      status: typeof RecordStatus.Refused;
      errorCode: Ap2ErrorCode;
      message: string;
      response: McpToolResult;
    };

/** The `outcome` of one charge in `EmitChargeResponse` and in `ChargeResult`. */
type ChargeOutcome = Awaited<ReturnType<ProcessorClients['billing']['emitCharge']>>['outcome'];

const refused = (errorCode: Ap2ErrorCode, message: string): EmitChargeResult => ({
  status: RecordStatus.Refused,
  errorCode,
  message,
  response: ap2ErrorResult(errorCode, message),
});

function amount(cents: number | undefined, field = 'amountCents'): bigint | undefined {
  if (cents === undefined) return undefined;
  if (!Number.isSafeInteger(cents)) {
    throw Object.assign(new TypeError(`${field} must be integer cents; got ${String(cents)}`), {code: 'invalid_request'});
  }
  return centsToProto(cents, field);
}

function discountAmount(cents: number | undefined): bigint | undefined {
  if (cents === undefined) return undefined;
  if (!Number.isSafeInteger(cents) || cents >= 0) {
    throw Object.assign(new TypeError(`discountCents must be a negative integer; got ${String(cents)}`), {code: 'invalid_request'});
  }
  return centsToProto(cents, 'discount_cents');
}

const chargeItem = (
  actor: Extract<Acting, {ok: true}>['actor'],
  options: EmitChargeOptions | EmitChargesItem,
  idempotencyKey: string,
  clientSigning?: boolean,
  signedMandates?: readonly SignedMandate[],
) => ({
  checkoutId: options.checkoutId ?? '',
  ...(options.cartId !== undefined ? {cartId: options.cartId} : {}),
  actor: ACTOR.toProto(actor),
  idempotencyKey,
  ...(options.lineItemId !== undefined ? {lineItemId: options.lineItemId} : {}),
  amountCents: amount(options.amountCents, 'amountCents'),
  ...(options.usage !== undefined ? {usage: CHARGE_USAGE.toProto(CHARGE_USAGE.fromInput(options.usage))} : {}),
  ...(options.discountCents !== undefined ? {discountCents: discountAmount(options.discountCents)} : {}),
  reason: options.reason,
  follows: options.follows,
  ...(clientSigning ? {clientSigning: true} : {}),
  ...(signedMandates?.length ? {signedMandates: signedMandatesToProto(signedMandates)} : {}),
});

function target(options: {checkoutId?: string; cartId?: string}, rpc: string): void {
  const named = [options.checkoutId, options.cartId].filter((v) => v !== undefined);
  if (named.length !== 1 || typeof named[0] !== 'string' || named[0].trim() === '') {
    throw new TypeError(`${rpc} needs exactly one of a non-empty checkoutId and a non-empty cartId`);
  }
}

const opening = (on: Extract<Acting, {ok: true}>, options: CartChargeOptions) => ({
  resource: on.client.merchant.resource.href,
  ...(options.tool !== undefined ? {tool: options.tool, contractHash: on.client.toolContracts.get(options.tool) ?? undefined} : {}),
  ...(options.args !== undefined ? {argsHash: argsHash(options.args)} : {}),
  ...(options.lineItems?.length ? {lineItems: options.lineItems.map(lineFields)} : {}),
  ...(options.budgetCents !== undefined ? {budgetCents: amount(options.budgetCents, 'budgetCents')} : {}),
  ...(options.predictedBudgetCents !== undefined
    ? {predictedBudgetCents: amount(options.predictedBudgetCents, 'predictedBudgetCents')}
    : {}),
  ...(options.description !== undefined ? {description: options.description} : {}),
  ...(options.requiredBuyerFields?.length
    ? {requiredBuyerFields: options.requiredBuyerFields.map((f) => buyerFieldCodec.toProto(f, 'required_buyer_fields'))}
    : {}),
  ...(options.reopenClosedCart ? {reopenClosedCart: true} : {}),
});

const receiptChecks = (on: Extract<Acting, {ok: true}>, options: EmitChargeOptions | EmitChargesItem, idempotencyKey: string, checkoutId: string): PreparedChecks => ({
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
      return refused(o.errorCode, o.message);
    case 'reauthorizationRequired': {
      const approvalUrl = new URL(o.value.approvalUrl);
      const supportedPaymentMethods = o.value.supportedPaymentMethods.map((m, i) =>
        methodOf(m, `reauthorization_required.supported_payment_methods[${i}]`),
      );
      assertWalletPaymentMethods(supportedPaymentMethods, wallets);
      const requestedBudgetCents =
        o.value.requestedBudgetCents !== undefined
          ? centsFromProto(o.value.requestedBudgetCents, 'reauthorization_required.requested_budget_cents')
          : undefined;
      const predictedBudgetCents =
        o.value.predictedBudgetCents !== undefined
          ? centsFromProto(o.value.predictedBudgetCents, 'reauthorization_required.predicted_budget_cents')
          : undefined;
      return {
        status: RecordStatus.ReauthorizationRequired,
        idempotencyKey: o.value.idempotencyKey,
        ...(o.value.reauthorizationId ? {reauthorizationId: o.value.reauthorizationId} : {}),
        approvalUrl,
        ...(requestedBudgetCents !== undefined ? {requestedBudgetCents} : {}),
        ...(predictedBudgetCents !== undefined ? {predictedBudgetCents} : {}),
        ...(o.value.reason ? {reason: o.value.reason} : {}),
        supportedPaymentMethods,
        authorization: authorizationOf(o.value.authorization),
        response: plainOutboundResult({
          status: RecordStatus.ReauthorizationRequired,
          checkout_id: o.value.checkoutId,
          ...(o.value.reauthorizationId ? {reauthorization_id: o.value.reauthorizationId} : {}),
          approval_url: approvalUrl.href,
          ...(requestedBudgetCents !== undefined ? {requested_budget_cents: requestedBudgetCents} : {}),
          ...(predictedBudgetCents !== undefined ? {predicted_budget_cents: predictedBudgetCents} : {}),
          ...(o.value.reason ? {reason: o.value.reason} : {}),
          ...(supportedPaymentMethods.length > 0 ? {supported_payment_methods: supportedPaymentMethods} : {}),
          next_step:
            supportedPaymentMethods.some((m) => m.method === 'wallet')
              ? 'Reauthorization is required. Invoke the wallet tool in supported_payment_methods or ask the user to approve at approval_url, then retry the call.'
              : 'Reauthorization is required. Ask the user to approve a new budget at approval_url, then retry the call.',
        }),
      };
    }
    case 'recorded': {
      if (!o.value.chargeReceipt) {
        throw new LaneManagedApiError(502, 'EmitCharge recorded response is missing charge_receipt', undefined, {code: 'internal'});
      }
      const receipt = ChargeReceipt.fromProto(o.value.chargeReceipt);
      return {
        status: RecordStatus.Recorded,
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

/**
 * Bills an authorized checkout (one line item or an unattached budget-only charge) with one stateless `EmitCharge`
 * call, and holds nothing in this process. Lane orders the charges of a checkout; the merchant does not. A merchant
 * that does not want to wait leaves the promise unawaited, and awaits each charge before it closes the checkout: Lane
 * refuses a charge that arrives after the close with `ap2_checkout_closed`. Over the approved budget it answers the
 * reauthorization challenge (wallet MCP methods + approval URL) and the key to retry with.
 *
 * A charge on a `cartId` of the caller opens the checkout of a cart that no buyer approved and answers
 * `payment_required` with the handoff, the same handoff while the buyer has yet to approve, and records the charge once
 * the checkout is authorized; a retry with the same key records it once. With `signingKeys` or `signer`, it signs the
 * cart mandate and the charge receipt that Lane prepares, each after a check against this call that fails closed: a
 * prepared mandate that does not match throws `LaneManagedApiError` with status 502 and signs nothing. Throws
 * `TypeError` when the options name both or neither of `checkoutId` and `cartId`.
 */
export async function emitCharge(on: Acting, options: EmitChargeOptions): Promise<EmitChargeResult> {
  target(options, 'emitCharge');
  if (!on.ok) return refused(on.errorCode, on.message);
  if (options.cartId !== undefined && on.actor === 'merchant') {
    return refused('ap2_caller_unauthenticated', `cart "${options.cartId}" belongs to one caller: charge it on lane.as(caller) or lane.fromContext(ctx)`);
  }
  const key = options.idempotencyKey ?? `chg_${randomUUID().replace(/-/g, '')}`;
  const {clientSigning, merchant, signer, wallets} = on.client;
  const cart = options.cartId !== undefined ? options : null;
  const open = cart ? opening(on, cart) : undefined;
  const request = (signedMandates?: readonly SignedMandate[]) => ({...chargeItem(on.actor, options, key, clientSigning, signedMandates), ...open});
  const lines = cart ? callLines(cart) : undefined;
  const checks = (checkoutId: string): PreparedChecks => ({
    ...receiptChecks(on, options, key, checkoutId),
    ...(cart && open && on.actor !== 'merchant'
      ? {
          cart: cartCheck({
            resource: merchant.resource.href,
            sub: on.actor.sub,
            ...(open.tool !== undefined ? {tool: open.tool} : {}),
            ...(open.argsHash !== undefined ? {argsHash: open.argsHash} : {}),
            ...(open.contractHash !== undefined ? {contractHash: open.contractHash} : {}),
            ...(lines ? {lines} : {}),
            ...(cart.budgetCents !== undefined ? {budgetCents: cart.budgetCents} : {}),
            ...(cart.predictedBudgetCents !== undefined ? {predictedBudgetCents: cart.predictedBudgetCents} : {}),
            ...(cart.description !== undefined ? {description: cart.description} : {}),
            ...(on.client.provider.keys ? {acceptedProcessors: [on.client.provider.keys.issuer]} : {}),
            ...(cart.requiredBuyerFields ? {requiredBuyerFields: cart.requiredBuyerFields} : {}),
            cartExtensions: undefined,
          }),
        }
      : {}),
  });
  const signed: SignedMandate[] = [];
  let res = await on.client.rpc.billing.emitCharge(request());
  for (let round = 0; res.outcome.case === 'signingRequired'; round++) {
    if (!clientSigning) {
      throw new LaneManagedApiError(502, 'unexpected signing_required response from EmitCharge when clientSigning is disabled', undefined, {code: 'internal'});
    }
    if (round === SIGNING_ROUNDS) throw new LaneManagedApiError(502, 'EmitCharge asked to sign more rounds than a charge has', undefined, {code: 'internal'});
    const prepared = res.outcome.value;
    const checkoutId = options.checkoutId ?? prepared.checkoutId;
    if (!checkoutId) throw new LaneManagedApiError(502, 'EmitCharge asked to sign a mandate of no checkout', undefined, {code: 'internal'});
    const kinds = new Set<string>(parseUnsignedMandates(prepared.mandates, 'emit_charge.signing_required').map((m) => m.kind));
    const asked: PreparedChecks = Object.fromEntries(Object.entries(checks(checkoutId)).filter(([kind]) => kinds.has(kind)));
    signed.push(...(await signMandates(checkPreparedMandates('emit_charge', prepared, asked), signer)));
    res = await on.client.rpc.billing.emitCharge(request(signed));
  }
  return chargeResult(res.outcome, wallets, (p) => {
    const handoff = handoffOf(p, cart?.args ?? null, wallets);
    return {status: HandoffStatus.PaymentRequired, handoff, response: plainOutboundResult(handoff)};
  });
}

/**
 * Bills several charges with one `EmitCharges` call and answers one result per item, in the order of `charges`. Lane
 * records each item on its own, so the batch is not atomic: an item can be refused while the others record. Every
 * item carries an idempotency key, so a repeat of the same batch records each charge at most once. A blank key, or an
 * item that names both or neither of `checkoutId` and `cartId`, throws `TypeError` before any call; an empty batch
 * answers `[]` without a call. A batch opens no checkout: an item on a cart with no authorized checkout is refused
 * with `ap2_mandate_missing`, or `ap2_checkout_closed` when its checkout is closed.
 */
export async function emitCharges(on: Acting, charges: readonly EmitChargesItem[]): Promise<EmitChargeResult[]> {
  for (const c of charges) {
    if (typeof c.idempotencyKey !== 'string' || c.idempotencyKey.trim() === '') throw new TypeError('emitCharges requires a non-empty idempotencyKey on every charge');
    target(c, 'emitCharges');
  }
  if (!on.ok) return charges.map(() => refused(on.errorCode, on.message));
  if (charges.length === 0) return [];
  const {clientSigning, wallets} = on.client;
  const res = await on.client.rpc.billing.emitCharges({
    charges: charges.map((c) => chargeItem(on.actor, c, c.idempotencyKey, clientSigning)),
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return charges.map(() => refused(o.errorCode, o.message));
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
  if (pending.length === 0) return results;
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
    for (const p of pending) results[p.index] = refused(o2.errorCode, o2.message);
    return results;
  }
  for (const [j, itemOutcome] of itemOutcomes('emit_charges', o2.value.results, pending.length).entries()) {
    results[pending[j]!.index] =
      itemOutcome.case === 'signingRequired'
        ? refused('ap2_charge_invalid', 'Lane asked to sign the charge receipt of this item again after the client signed it')
        : chargeResult(itemOutcome, wallets);
  }
  return results;
}
