/**
 * @file `Quote`, the immutable quote and checkout resource handle (`quoteId`, `checkoutId`, `snapshot`, `add`,
 * `remove`, `clear`, `items`, `status`, `freeze`, `checkout`, `get`, `emitCharge`, `chargeStep`, `updatePricing`,
 * `close`, `withReceipt`, `cancel`, `reverse`, `updateReceipt`, `cancelSubscription`), `PaidCheckout`,
 * `PaymentNotAdmitted`, `getCheckout`, `closeWithRetry`, `bindTool`, and the quote references (`QuoteRef`,
 * `QuoteTarget`).
 */

import {QuoteSnapshot, type VariablePriceAdjustment} from '../line-items/quote.js';
import {lineFields, type LineItemInput} from '../line-items/line-items.js';
import {Checkout, type AuthorizationSummary} from '../checkout/checkout.js';
import type {CheckoutOptions, FreezeOptions, FrozenQuote, ToolBinding} from '../checkout/handoff.js';
import {ACTOR, callerToProto, type CallerIdentity} from '../checkout/identities.js';
import {HandoffStatus, RecordStatus} from '../definitions.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import {retryableStatus, type McpToolResult} from '../lib/common.js';
import type {CheckoutState} from '../lib/proto.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {ChargeUsageInput, PaymentReceiptMandate} from '../mandates/receipts.js';
import {UNSIGNABLE_PRICE_ID} from '../mandates/prepared.js';
import {LanePaymentsError} from '../transport/connect.js';
import {
  ActorClient,
  actingOf,
  answered,
  callerOf,
  deriveActor,
  okRefused,
  settled,
  statusRefused,
  type Acting,
  type ActingCaller,
} from './base.js';
import {
  emitCharge,
  updateChargeReceipt,
  type BillingRecordedResult,
  type CheckoutChargeOptions,
  type EmitChargeResult,
  type UpdateChargeReceiptInput,
  type UpdateChargeReceiptResult,
} from './charges.js';
import {updatePricing, type PricingUpdatedResult, type UpdatePricingOptions, type UpdatePricingResult} from './pricing.js';
import {
  bindingOf,
  freezeQuote,
  openCheckout,
  quoteRefused,
  type QuoteNotAdmitted,
  type PaidCheckoutFields,
} from './freeze-checkout.js';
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
import {
  cancelSubscription,
  singleRecurringLineItemId,
  type CancelSubscriptionOptions,
  type CancelSubscriptionResult,
} from './subscriptions.js';

/** A charge or subscription that the window did not admit: a reauthorization, a handoff or a refusal, each with its MCP result. */
export type ChargeNotAdmitted = Exclude<EmitChargeResult, {status: typeof RecordStatus.Recorded}>;

/** A pricing update that did not succeed immediately: a reauthorization challenge or a refusal, each with its MCP result. */
export type PricingUpdateNotAdmitted = Exclude<UpdatePricingResult, {status: 'updated'}>;

/** A freeze, checkout, charge, or pricing update outcome that was not admitted, carrying the MCP result to return to the agent. */
export type PaymentFailure = QuoteNotAdmitted | ChargeNotAdmitted | PricingUpdateNotAdmitted;

/** Normalized non-admitted payment status exposed on `PaymentNotAdmitted.status`. */
export type PaymentNotAdmittedStatus =
  | typeof HandoffStatus.PaymentRequired
  | ChargeNotAdmitted['status']
  | PricingUpdateNotAdmitted['status'];

function failureStatus(outcome: PaymentFailure): PaymentNotAdmittedStatus {
  if ('status' in outcome) return outcome.status;
  return outcome.stage === 'handoff' ? HandoffStatus.PaymentRequired : RecordStatus.Refused;
}

/**
 * The one failure of an operation that the buyer has not approved or that Lane refuses, thrown by `Quote.freeze`,
 * `Quote.checkout`, `emitCharge`, `updatePricing`, `chargeStep`, and the same operations of a client or a
 * `lane.tool` context: buyer approval is needed (`payment_required`), buyer reauthorization is needed
 * (`reauthorization_required`), or Lane refused it (`refused`). `status` names which, `result` is the MCP result to
 * answer, and `outcome` is the full answer. `lane.tool` and `lane.paidTool` catch this error and answer `result`.
 */
export class PaymentNotAdmitted extends Error {
  readonly status: PaymentNotAdmittedStatus;
  readonly result: McpToolResult;
  readonly outcome: PaymentFailure;

  constructor(outcome: PaymentFailure) {
    const status = failureStatus(outcome);
    super(`payment was not admitted: ${status}`);
    this.name = 'PaymentNotAdmitted';
    this.status = status;
    this.result = outcome.response;
    this.outcome = outcome;
  }
}

/** Answers a recorded charge, and throws `PaymentNotAdmitted` for any other answer. */
export function recorded(res: EmitChargeResult): BillingRecordedResult {
  if (res.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(res);
  return res;
}

/** Answers an accepted pricing update, and throws `PaymentNotAdmitted` for any other answer. */
export function updated(res: UpdatePricingResult): PricingUpdatedResult {
  if (res.status !== 'updated') throw new PaymentNotAdmitted(res);
  return res;
}

/** The lifecycle state of a `Quote`, derived from the quote and its freezing checkout when present. */
export type QuoteStatusState = 'open' | CheckoutState;

/** Combined snapshot of a `Quote` and, once frozen, the `Checkout` that froze it. */
export type QuoteStatus = {
  readonly quoteId: string;
  readonly status: QuoteStatusState;
  readonly quote: QuoteSnapshot;
  readonly checkout: Checkout | null;
};

/** Structured reference to a `Quote` by `quoteId`, `checkoutId`, and/or `Checkout` snapshot. */
export type QuoteRef = {
  quoteId?: string;
  checkoutId?: string;
  checkout?: Checkout;
};

/** The quote that a handle names for its life: a `quoteId`, a `Checkout`, or a `QuoteRef`. */
export type QuoteTarget = string | Checkout | QuoteRef;

/** The options of a `Quote` call that changes the quote: an idempotency key and a reason. */
export type ClearQuoteOptions = {
  /** Merchant-set key: a repeat of a call with the same key is one quote event. Omit it and every call is a new event. */
  idempotencyKey?: string;
  reason?: string;
};

/**
 * The options of `Quote.add`: one line item (catalog `lineItemId`, inline `item`, or ad-hoc `id`/`title`)
 * with its price. `quantity` defaults to 1.
 */
export type AddLineItemOptions = ClearQuoteOptions &
  LineItemInput & {
    tool?: string;
  };

/** The options of `Quote.remove`; without `quantity`, the whole line goes. */
export type RemoveLineItemOptions = ClearQuoteOptions & {
  lineItemId: string;
  quantity?: number;
};

/** Options for `Quote.emitCharge`: every checkout charge field except `checkoutId` and `quoteId`. */
export type QuoteChargeOptions = Omit<CheckoutChargeOptions, 'checkoutId' | 'quoteId'>;

/** The `lane.tool` that a handle serves: the tool name, its contract hash, and what an `autoClose` checkout turns on. */
export type ToolOfQuote = {
  readonly name: string;
  readonly contractHash: string;
  readonly autoClose: () => void;
};

/**
 * Options for `Quote.updatePricing`: submit or adjust variable line item prices (via `lineItems`, or
 * shorthand `expectedCents` / `estimatedUnits` with optional `lineItemId`), or update a budget-only checkout's
 * `expectedTotalCents` or `budgetCents`, without emitting a billing event.
 */
export type QuotePricingOptions = Omit<UpdatePricingOptions, 'checkoutId'> & {
  /** Shorthand variable line item id when passing `expectedCents` or `estimatedUnits` directly; defaults to the single variable line item. */
  lineItemId?: string;
  /** Shorthand updated price estimate in integer cents for one variable line item. */
  expectedCents?: number;
  /** Shorthand updated estimated unit quantity for one rated variable line item. */
  estimatedUnits?: string;
};

/** Options for `Quote.close` and `Quote.withReceipt`: optional `orderId` defaults to `ord_<checkoutId>`. */
export type QuoteCloseOptions = Omit<CloseCheckoutOptions, 'checkoutId' | 'orderId'> & {
  orderId?: string;
};

/** Options for `Quote.cancel`: optional cancellation reason and custom tool output content. */
export type QuoteCancelOptions = Omit<CancelCheckoutOptions, 'checkoutId'>;

/** Options for `Quote.reverse`: optional partial amount, idempotency key, reason, and custom tool output content. */
export type QuoteReverseOptions = Omit<ReverseCheckoutOptions, 'checkoutId'>;

/** Input for `Quote.updateReceipt`: delivery `proofHash` with optional metadata and customer id. */
export type QuoteReceiptInput = Omit<UpdateReceiptInput, 'checkoutId'>;

/** Options for `Quote.cancelSubscription`: optional `lineItemId` (defaults to the single recurring line) and content. */
export type QuoteCancelSubscriptionOptions = Omit<CancelSubscriptionOptions, 'checkoutId' | 'lineItemId'> & {
  lineItemId?: string;
};

/**
 * Options for `chargeStep`: charge parameters except `idempotencyKey`, which is derived deterministically from
 * `stepId`. Use `when: 'before'` (default) to admit the charge before running `work`, or `when: 'after'` (or pass a
 * callback `(value) => ...`) to bill based on the work result.
 */
export type ChargeStepOptions = {
  /** Positive integer cents to bill (required on budget-only checkouts and unrated variable lines). */
  amountCents?: number;
  /** Target line item id; defaults to the first billable line item on the active checkout snapshot. */
  lineItemId?: string;
  /** Structured usage billed for a rated variable line item. */
  usage?: ChargeUsageInput;
  /** Negative discount cents (`<= -1`) for an unrated variable line item. */
  discountCents?: number;
  /** Optional merchant reason attached to the charge. */
  reason?: string;
  /** Optional `idempotencyKey` of the prior charge this step follows. */
  follows?: string;
  /** Whether to record the charge `'before'` (default) or `'after'` running `work`. */
  when?: 'before' | 'after';
};

/** Charge specification for `chargeStep`: positive integer cents, `ChargeStepOptions`, or a function of `work`'s result. */
export type ChargeStepSpec<T = unknown> =
  | number
  | ChargeStepOptions
  | ((value: T) => number | Omit<ChargeStepOptions, 'when'>);

/** Return value of `chargeStep`: the result of `work` paired with the recorded billing outcome. */
export type ChargeStepResult<T> = {
  readonly value: T;
  readonly billing: BillingRecordedResult;
};

/** Normalized init target for constructing a `Quote`. */
type ParsedQuoteInit = {
  readonly quoteId?: string;
  readonly checkoutId?: string;
  readonly snapshot?: Checkout;
};

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseQuoteId(quoteId: string, caller: string): string {
  const trimmed = nonEmptyString(quoteId);
  if (!trimmed) throw new TypeError(`${caller} requires a non-empty quoteId`);
  return trimmed;
}

function parseCheckoutTarget(target: string | Checkout, caller: string): {checkoutId: string; snapshot?: Checkout} {
  if (target instanceof Checkout) {
    const id = nonEmptyString(target.checkoutId);
    if (!id) throw new TypeError(`${caller} requires a Checkout with a non-empty checkoutId`);
    return {checkoutId: id, snapshot: target};
  }
  const id = nonEmptyString(target);
  if (!id) throw new TypeError(`${caller} requires a non-empty checkoutId or Checkout`);
  return {checkoutId: id};
}

function parseQuoteInit(target: string | Checkout | QuoteRef, caller: string): ParsedQuoteInit {
  if (typeof target === 'string') {
    return {quoteId: parseQuoteId(target, caller)};
  }
  if (target instanceof Checkout) {
    const parsed = parseCheckoutTarget(target, caller);
    const quoteId = nonEmptyString(target.quoteId) ?? undefined;
    return {quoteId, checkoutId: parsed.checkoutId, snapshot: parsed.snapshot};
  }
  if (!target || typeof target !== 'object') {
    throw new TypeError(`${caller} requires a non-empty quoteId, Checkout, or {quoteId, checkoutId, checkout}`);
  }
  const quoteId = target.quoteId !== undefined ? parseQuoteId(target.quoteId, caller) : undefined;
  let checkoutId: string | undefined;
  let snapshot: Checkout | undefined;
  if (target.checkout !== undefined) {
    const parsed = parseCheckoutTarget(target.checkout, caller);
    checkoutId = parsed.checkoutId;
    snapshot = parsed.snapshot;
  }
  if (target.checkoutId !== undefined) {
    const parsedId = parseCheckoutTarget(target.checkoutId, caller).checkoutId;
    if (checkoutId !== undefined && checkoutId !== parsedId) {
      throw new RangeError(`${caller} received conflicting checkoutId "${parsedId}" and checkout.checkoutId "${checkoutId}"`);
    }
    checkoutId = parsedId;
  }
  const resolvedQuoteId = quoteId ?? (snapshot ? (nonEmptyString(snapshot.quoteId) ?? undefined) : undefined);
  if (!resolvedQuoteId && !checkoutId) {
    throw new TypeError(`${caller} requires at least one of quoteId, checkoutId, or checkout`);
  }
  return {
    ...(resolvedQuoteId ? {quoteId: resolvedQuoteId} : {}),
    ...(checkoutId ? {checkoutId} : {}),
    ...(snapshot ? {snapshot} : {}),
  };
}

function quoteCaller(on: ActingCaller): Extract<ActingCaller, {ok: true}> {
  if (!on.ok) throw Object.assign(new TypeError(`${on.errorCode}: ${on.message}`), {code: on.errorCode});
  return on;
}

const write = (
  quoteId: string,
  caller: Extract<ActingCaller, {ok: true}>['caller'],
  options: ClearQuoteOptions,
) => ({
  quoteId: quoteId,
  actor: ACTOR.toProto(caller),
  idempotencyKey: options.idempotencyKey,
  reason: options.reason,
});

/** Answers the checkout as it is stored now, or null when it is missing, is not the caller's, or there is no caller. */
export async function getCheckout(on: Acting, checkoutId: string): Promise<Checkout | null> {
  if (!on.ok) return null;
  const res = await on.client.rpc.checkout.getCheckout({checkoutId, actor: ACTOR.toProto(on.actor)});
  const {checkout} = answered(res.outcome).value;
  return checkout ? Checkout.fromProto(checkout, 'checkout') : null;
}

async function addLine(
  on: ActingCaller,
  quoteId: string,
  options: AddLineItemOptions,
): Promise<QuoteSnapshot> {
  if (options.lineItemId === undefined && options.item === undefined && options.id === undefined) {
    throw new TypeError('Quote.add requires lineItemId, item, or id');
  }
  const quantity = options.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new RangeError('Quote.add quantity must be a positive integer');
  }
  const {client, caller} = quoteCaller(on);
  if (client.clientSigning && options.priceId !== undefined) throw new TypeError(UNSIGNABLE_PRICE_ID);
  const res = await client.rpc.quote.addQuoteLine({...write(quoteId, caller, options), ...lineFields(options), tool: options.tool});
  const o = settled(res.outcome);
  if (o.case !== 'refused') return QuoteSnapshot.fromProto(o.value);
  const hint = o.errorCode === 'quote_frozen' ? `; ${FROZEN_ADD}` : '';
  throw Object.assign(new Error(`${o.errorCode}: ${o.message}${hint}`), {code: o.errorCode});
}

const FROZEN_ADD =
  'a tool that adds its lines and freezes them in one call runs again after the buyer approves, so pass the lines to freeze({ tool, args, lineItems }) in place of add, and a repeat answers the same frozen quote';

async function removeLine(
  on: ActingCaller,
  quoteId: string,
  options: RemoveLineItemOptions,
): Promise<QuoteSnapshot> {
  const lineItemId = options.lineItemId?.trim();
  if (!lineItemId) {
    throw new TypeError('Quote.remove requires a non-empty lineItemId');
  }
  if (options.quantity !== undefined && (!Number.isInteger(options.quantity) || options.quantity < 1)) {
    throw new RangeError('Quote.remove quantity must be a positive integer');
  }
  const {client, caller} = quoteCaller(on);
  const res = await client.rpc.quote.removeQuoteLine({...write(quoteId, caller, options), lineItemId, quantity: options.quantity});
  return QuoteSnapshot.fromProto(answered(res.outcome).value);
}

async function clearSession(
  on: ActingCaller,
  quoteId: string,
  options: ClearQuoteOptions,
): Promise<QuoteSnapshot> {
  const {client, caller} = quoteCaller(on);
  return QuoteSnapshot.fromProto(
    answered((await client.rpc.quote.clearQuote(write(quoteId, caller, options))).outcome).value,
  );
}

async function sessionItems(on: ActingCaller, quoteId: string): Promise<QuoteSnapshot> {
  const {client, caller} = quoteCaller(on);
  return QuoteSnapshot.fromProto(
    answered((await client.rpc.quote.getQuote({quoteId: quoteId, caller: callerToProto(caller)})).outcome).value,
  );
}

async function quoteStatus(on: ActingCaller, quoteId: string): Promise<QuoteStatus> {
  const {client, caller} = quoteCaller(on);
  const quote = QuoteSnapshot.fromProto(
    answered((await client.rpc.quote.getQuote({quoteId: quoteId, caller: callerToProto(caller)})).outcome).value,
  );
  if (!quote.frozenFor) {
    return {quoteId, status: 'open', quote, checkout: null};
  }
  const res = await client.rpc.checkout.getCheckout({checkoutId: quote.frozenFor, actor: ACTOR.toProto(caller)});
  const {checkout: protoCheckout} = answered(res.outcome).value;
  const checkout = protoCheckout ? Checkout.fromProto(protoCheckout, 'checkout') : null;
  return {
    quoteId,
    status: checkout ? checkout.state : 'awaiting_approval',
    quote,
    checkout,
  };
}

function normalizeStepOptions(
  input: number | Omit<ChargeStepOptions, 'when'>,
): Omit<ChargeStepOptions, 'when'> {
  if (typeof input === 'number') return {amountCents: input};
  return input;
}

/**
 * Resolves `QuotePricingOptions` shorthand (`lineItemId`, `expectedCents`, `estimatedUnits`) into the wire
 * `lineItems` adjustment array, loading the checkout snapshot via `loadSnapshot` if needed.
 */
export async function resolvePricingOptions(
  callerLabel: string,
  options: QuotePricingOptions,
  loadSnapshot: () => Promise<Checkout | null>,
): Promise<Omit<UpdatePricingOptions, 'checkoutId'>> {
  const {lineItemId, expectedCents, estimatedUnits, lineItems: explicitAdjustments, ...rest} = options;
  let lineItems: readonly VariablePriceAdjustment[] | undefined = explicitAdjustments;
  if (expectedCents !== undefined || estimatedUnits !== undefined || lineItemId !== undefined) {
    if (explicitAdjustments !== undefined) {
      throw new TypeError(`${callerLabel} takes either lineItems or shorthand expectedCents/estimatedUnits, not both`);
    }
    let targetId = lineItemId;
    if (targetId === undefined) {
      const snapshot = await loadSnapshot();
      const variableLines = (snapshot?.cart.line_items ?? []).filter((l) => l.price.type === 'variable');
      if (variableLines.length === 1) {
        targetId = variableLines[0]!.id;
      } else if (variableLines.length === 0) {
        throw new TypeError(`${callerLabel} has no variable line items; pass expectedTotalCents for budget-only checkouts`);
      } else {
        throw new TypeError(`${callerLabel} has multiple variable line items; pass lineItemId or lineItems`);
      }
    }
    lineItems = [
      {
        lineItemId: targetId,
        ...(expectedCents !== undefined ? {expectedCents} : {}),
        ...(estimatedUnits !== undefined ? {estimatedUnits} : {}),
      },
    ];
  }
  return {
    ...rest,
    ...(lineItems !== undefined ? {lineItems} : {}),
  };
}

const CLOSE_RETRY_DELAYS_MS = [200, 500] as const;

/** Closes a `Quote` checkout with bounded retries on `store_conflict` and transient HTTP statuses. */
export async function closeWithRetry(
  quote: Quote,
  options: QuoteCloseOptions,
): Promise<CloseCheckoutResult> {
  let attempt = 0;
  for (;;) {
    try {
      const closed = await quote.close(options);
      if (closed.ok || closed.errorCode !== 'store_conflict' || attempt >= CLOSE_RETRY_DELAYS_MS.length) {
        return closed;
      }
    } catch (err) {
      const transient = err instanceof LanePaymentsError && retryableStatus(err.status);
      if (!transient || attempt >= CLOSE_RETRY_DELAYS_MS.length) throw err;
    }
    const delayMs = CLOSE_RETRY_DELAYS_MS[attempt]!;
    attempt++;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

let toolOf: (quote: Quote, tool: ToolOfQuote) => void;

/**
 * Binds `quote` to the `lane.tool` that names it: a freeze whose binding names that tool sends its contract hash, and
 * a checkout with `autoClose` turns on the automatic close of that tool.
 */
export const bindTool = (quote: Quote, tool: ToolOfQuote): void => toolOf(quote, tool);

/**
 * The resource handle of one quote across its full lifecycle, bound to an actor. A handle names one quote for its
 * life: no method changes the quote it names. Before freeze, it stages line items (`add`, `remove`, `clear`, `items`,
 * `status`); `freeze` signs its CartMandate and `checkout` opens buyer approval; after freeze (or when constructed for
 * an existing `checkoutId` / `Checkout`), it reads, bills, reprices, and settles the checkout (`get`, `emitCharge`, `chargeStep`,
 * `updatePricing`, `close`, `withReceipt`, `cancel`, `reverse`, `updateReceipt`, `cancelSubscription`). The handle
 * records the checkout id that an operation learns; it has no public setter.
 */
export class Quote extends ActorClient {
  #quoteId?: string;
  #checkoutId?: string;
  #snapshot?: Checkout;
  #bound?: {binding: ToolBinding; args: unknown};
  #tool?: ToolOfQuote;

  constructor(target: string | Checkout | QuoteRef) {
    super();
    const parsed = parseQuoteInit(target, 'Quote');
    this.#quoteId = parsed.quoteId;
    this.#checkoutId = parsed.checkoutId;
    this.#snapshot = parsed.snapshot;
  }

  /** The active quote identifier targeted by pre-freeze and quote-scoped operations, or `null` when bound only to a `checkoutId`. */
  get quoteId(): string | null {
    return this.#quoteId ?? null;
  }

  /** The active checkout identifier targeted by post-freeze operations, or `null` while the quote is open and unfrozen. */
  get checkoutId(): string | null {
    return this.#checkoutId ?? null;
  }

  /** The most recently observed `Checkout` snapshot for the current `checkoutId`, or `null` when not yet loaded. */
  get snapshot(): Checkout | null {
    return this.#snapshot ?? null;
  }

  static {
    toolOf = (quote, tool) => {
      quote.#tool = tool;
    };
  }

  #requireQuoteId(method: string): string {
    if (!this.#quoteId) {
      throw new TypeError(`Quote.${method} requires a handle that names a quoteId`);
    }
    return this.#quoteId;
  }

  async #resolveCheckoutId(method: string): Promise<string | null> {
    if (this.#checkoutId) return this.#checkoutId;
    const snapshot = await sessionItems(await callerOf(this), this.#requireQuoteId(method));
    if (!snapshot.frozenFor) return null;
    this.#checkoutId ??= snapshot.frozenFor;
    return snapshot.frozenFor;
  }

  #unfrozenMessage(): string {
    return `quote "${this.#quoteId ?? ''}" is not frozen`;
  }

  #rememberCheckout(targetId: string, checkout: Checkout): void {
    if (this.#checkoutId === targetId && checkout.checkoutId === targetId) this.#snapshot = checkout;
  }

  /**
   * Adds one line item and answers the quote snapshot. A line item whose id the quote already holds merges
   * into it at the same price type, terms and unit price. Throws `quote_line_items_conflict` for a line item of that id
   * at any other price, `quote_frozen` on a frozen quote and `line_item_unavailable` on an unknown line item. A tool
   * that adds and freezes its lines in one call runs again after the buyer approves, and that add throws `quote_frozen`:
   * it passes its lines to `freeze({tool, args, lineItems})` instead.
   */
  async add(options: AddLineItemOptions): Promise<QuoteSnapshot> {
    return addLine(await callerOf(this), this.#requireQuoteId('add'), options);
  }

  /**
   * Removes a quantity of one line item, or the whole line when `quantity` is absent or covers the line, and answers
   * the quote snapshot. Throws `quote_line_items_conflict` for a partial remove that leaves an amount that is
   * not whole cents, and `quote_frozen` on a frozen quote.
   */
  async remove(options: RemoveLineItemOptions): Promise<QuoteSnapshot> {
    return removeLine(await callerOf(this), this.#requireQuoteId('remove'), options);
  }

  /** Removes every line item of the quote and answers the empty snapshot. Throws `quote_frozen` on a frozen quote. */
  async clear(options: ClearQuoteOptions = {}): Promise<QuoteSnapshot> {
    return clearSession(await callerOf(this), this.#requireQuoteId('clear'), options);
  }

  /** Answers the quote snapshot: its line items, what it is due now and its expected total. */
  async items(): Promise<QuoteSnapshot> {
    return sessionItems(await callerOf(this), this.#requireQuoteId('items'));
  }

  /**
   * Answers the combined status of this quote (`open`, `awaiting_approval`, `authorized`, `closed`, or
   * `cancelled`), its `QuoteSnapshot`, and its `Checkout` when frozen. Caches the freezing checkout on this
   * handle when present.
   */
  async status(): Promise<QuoteStatus> {
    const st = await quoteStatus(await callerOf(this), this.#requireQuoteId('status'));
    if (st.checkout && (this.#checkoutId ?? st.checkout.checkoutId) === st.checkout.checkoutId) {
      this.#checkoutId = st.checkout.checkoutId;
      this.#snapshot = st.checkout;
    }
    return st;
  }

  /**
   * Freezes this quote: mints its checkout id, signs its CartMandate, records the checkout id on this handle, and
   * answers the frozen quote. With `tool` and `args` it binds the tool name and the argument hash, and the contract
   * hash only for the `lane.tool` that named this handle. A repeat with the same lines and binding answers the same
   * frozen quote with `duplicate: true`. When Lane refuses, it throws `PaymentNotAdmitted`.
   */
  async freeze<Args = unknown>(options: FreezeOptions<Args> = {}): Promise<FrozenQuote> {
    const quoteId = this.#requireQuoteId('freeze');
    const contractHash = this.#tool && options.tool === this.#tool.name ? this.#tool.contractHash : undefined;
    const frozen = await freezeQuote(await callerOf(this), quoteId, options, contractHash);
    if ('stage' in frozen) throw new PaymentNotAdmitted(frozen);
    if (this.#checkoutId !== frozen.checkoutId) this.#snapshot = undefined;
    this.#checkoutId = frozen.checkoutId;
    const binding = bindingOf(options, contractHash);
    this.#bound = binding ? {binding, args: options.args ?? {}} : undefined;
    return frozen;
  }

  /**
   * Opens the checkout of this frozen quote and answers the `PaidCheckout` once the buyer approved. The tool binding is
   * the binding of `options` when it names a tool, else the binding of this handle's `freeze`; it must equal the
   * binding of the CartMandate. When the buyer must approve (`payment_required`, with the handoff in
   * `outcome.handoff`), when Lane refuses, or when the quote is not frozen (`quote_not_frozen`), it throws
   * `PaymentNotAdmitted`.
   */
  async checkout<Args = unknown>(options: CheckoutOptions<Args> & {autoClose?: boolean} = {}): Promise<PaidCheckout> {
    const {autoClose, paymentMethods, customerId, ...bound} = options;
    const checkoutId = await this.#resolveCheckoutId('checkout');
    if (!checkoutId) throw new PaymentNotAdmitted(quoteRefused('quote_not_frozen', `${this.#unfrozenMessage()}: freeze it first`));
    const own = bound.tool !== undefined ? {binding: bindingOf(bound)!, args: bound.args ?? {}} : this.#bound;
    const res = await openCheckout(
      await callerOf(this),
      checkoutId,
      own?.binding,
      {...(paymentMethods ? {paymentMethods} : {}), ...(customerId !== undefined ? {customerId} : {})},
      own?.args ?? null,
      (fields) => deriveActor(this, new PaidCheckout(fields)),
    );
    if (!res.paid) throw new PaymentNotAdmitted(res);
    this.#snapshot = res.snapshot;
    if (autoClose) this.#tool?.autoClose();
    return res;
  }

  /**
   * Reads the checkout of this quote from the processor, caches the snapshot and identifiers on this handle,
   * and answers the `Checkout` or `null` when missing or not yet frozen.
   */
  async get(): Promise<Checkout | null> {
    const targetId = await this.#resolveCheckoutId('get');
    if (!targetId) return null;
    const loaded = await getCheckout(await actingOf(this), targetId);
    if (loaded) this.#rememberCheckout(targetId, loaded);
    return loaded;
  }

  /**
   * Bills one line (fixed, variable, budget-only, or recurring subscription) on the checkout of this quote and answers
   * the recorded charge or subscription. Uses the cached snapshot when present so recurring lines route directly to
   * `EmitSubscription` in one RPC. Throws `PaymentNotAdmitted` when the quote is not frozen (`quote_not_frozen`) or the
   * window does not admit the charge.
   */
  async emitCharge(options: QuoteChargeOptions = {}): Promise<BillingRecordedResult> {
    const targetId = await this.#resolveCheckoutId('emitCharge');
    if (!targetId) throw new PaymentNotAdmitted(statusRefused('quote_not_frozen', this.#unfrozenMessage()));
    return recorded(await emitCharge(
      await actingOf(this),
      {...options, checkoutId: targetId},
      {
        checkout: this.#snapshot,
        onCheckout: (fetched) => this.#rememberCheckout(targetId, fetched),
      },
    ));
  }

  /**
   * Runs one metered work unit paired with a deterministic idempotency key (`${checkoutId}:${stepId}` or
   * `${quoteId}:${stepId}`). Bills before running `work` by default so an over-budget or unapproved step never runs
   * expensive work, or after `work` when `when: 'after'` or `charge` is a function of `work`'s result. Throws
   * `PaymentNotAdmitted` when the charge is not admitted.
   */
  async chargeStep<T>(
    stepId: string,
    charge: ChargeStepSpec<T>,
    work: () => Promise<T> | T,
  ): Promise<ChargeStepResult<T>> {
    const trimmedStep = nonEmptyString(stepId);
    if (!trimmedStep) {
      throw new TypeError('Quote.chargeStep requires a non-empty stepId');
    }
    const prefix = this.#checkoutId ?? this.#quoteId;
    if (!prefix) {
      throw new TypeError('Quote.chargeStep requires an active checkoutId or quoteId');
    }
    const idempotencyKey = `${prefix}:${trimmedStep}`;
    const bill = async (raw: number | Omit<ChargeStepOptions, 'when'>): Promise<BillingRecordedResult> => {
      const opts = normalizeStepOptions(raw);
      const currentLines = this.#snapshot?.cart.line_items ?? [];
      const defaultLineItemId =
        opts.lineItemId ??
        (currentLines.length > 0
          ? (currentLines.find((l) => l.price.type !== 'discount')?.id ?? currentLines[0]!.id)
          : undefined);
      return this.emitCharge({
        ...(defaultLineItemId !== undefined ? {lineItemId: defaultLineItemId} : {}),
        ...(opts.amountCents !== undefined ? {amountCents: opts.amountCents} : {}),
        ...(opts.usage !== undefined ? {usage: opts.usage} : {}),
        ...(opts.discountCents !== undefined ? {discountCents: opts.discountCents} : {}),
        ...(opts.reason ? {reason: opts.reason} : {}),
        ...(opts.follows ? {follows: opts.follows} : {}),
        idempotencyKey,
      });
    };
    const billAfter = typeof charge === 'function' || (typeof charge === 'object' && charge.when === 'after');
    if (billAfter) {
      const value = await work();
      const resolved = typeof charge === 'function' ? charge(value) : charge;
      const billing = await bill(resolved);
      return {value, billing};
    }
    const billing = await bill(charge);
    const value = await work();
    return {value, billing};
  }

  /**
   * Submits or adjusts variable line item prices or budget estimates on this quote without emitting a billing event.
   * Throws `PaymentNotAdmitted` for a quote with no checkout, a reauthorization, or a refusal.
   */
  async updatePricing(options: QuotePricingOptions = {}): Promise<PricingUpdatedResult> {
    const targetId = await this.#resolveCheckoutId('updatePricing');
    if (!targetId) throw new PaymentNotAdmitted(statusRefused('checkout_not_approved', this.#unfrozenMessage()));
    const resolved = await resolvePricingOptions('Quote.updatePricing', options, async () =>
      this.#snapshot?.checkoutId === targetId ? this.#snapshot : this.get(),
    );
    const res = updated(await updatePricing(await actingOf(this), {...resolved, checkoutId: targetId}));
    this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Closes this quote checkout with order confirmation and optional delivery proof. `orderId` defaults to `ord_<checkoutId>`. */
  async close(options: QuoteCloseOptions = {}): Promise<CloseCheckoutResult> {
    const targetId = await this.#resolveCheckoutId('close');
    if (!targetId) return okRefused('checkout_not_approved', this.#unfrozenMessage());
    const orderId = options.orderId !== undefined ? options.orderId : `ord_${targetId}`;
    const res = await closeCheckout(await actingOf(this), {...options, checkoutId: targetId, orderId});
    if (res.ok) this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Closes this quote checkout and answers its MCP tool result; a refusal throws an `Error` with `code`. */
  async withReceipt(options: QuoteCloseOptions = {}): Promise<McpToolResult> {
    const closed = await this.close(options);
    if (!closed.ok) throw Object.assign(new Error(`${closed.errorCode}: ${closed.message}`), {code: closed.errorCode});
    return closed.result;
  }

  /** Cancels this quote checkout and releases its authorization hold. */
  async cancel(options: QuoteCancelOptions = {}): Promise<CancelCheckoutResult> {
    const targetId = await this.#resolveCheckoutId('cancel');
    if (!targetId) return okRefused('checkout_not_approved', this.#unfrozenMessage());
    const res = await cancelCheckout(await actingOf(this), {...options, checkoutId: targetId});
    if (res.ok) this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Reverses or refunds this closed quote checkout (full or partial). */
  async reverse(options: QuoteReverseOptions = {}): Promise<ReverseCheckoutResult> {
    const targetId = await this.#resolveCheckoutId('reverse');
    if (!targetId) return okRefused('checkout_not_approved', this.#unfrozenMessage());
    const res = await reverseCheckout(await actingOf(this), {...options, checkoutId: targetId});
    if (res.ok) this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Attests delivery with `proofHash` on this closed quote checkout. */
  async updateReceipt(input: QuoteReceiptInput): Promise<UpdateReceiptResult> {
    const targetId = await this.#resolveCheckoutId('updateReceipt');
    if (!targetId) {
      throw Object.assign(new Error(`checkout_not_approved: ${this.#unfrozenMessage()}`), {code: 'checkout_not_approved'});
    }
    return updateReceipt(await actingOf(this), {...input, checkoutId: targetId});
  }

  /** Replaces the proof hash of one charge receipt of this quote checkout, and keeps the old one in `prior_proof_hashes`. */
  async updateChargeReceipt(input: Omit<UpdateChargeReceiptInput, 'checkoutId'>): Promise<UpdateChargeReceiptResult> {
    const targetId = await this.#resolveCheckoutId('updateChargeReceipt');
    if (!targetId) return okRefused('checkout_not_approved', this.#unfrozenMessage());
    return updateChargeReceipt(await actingOf(this), {...input, checkoutId: targetId});
  }

  /**
   * Stops the subscription of one recurring line item on this quote checkout. When `options.lineItemId` is
   * omitted, resolves the single recurring line item from the cached or freshly read checkout snapshot.
   */
  async cancelSubscription(options: QuoteCancelSubscriptionOptions = {}): Promise<CancelSubscriptionResult> {
    const targetId = await this.#resolveCheckoutId('cancelSubscription');
    if (!targetId) return okRefused('checkout_not_approved', this.#unfrozenMessage());
    let lineItemId: string;
    if (options.lineItemId !== undefined) {
      lineItemId = options.lineItemId;
    } else {
      const snapshot = this.#snapshot?.checkoutId === targetId ? this.#snapshot : await this.get();
      if (!snapshot) {
        throw new TypeError(`Quote.cancelSubscription could not load checkout "${targetId}"; pass lineItemId`);
      }
      lineItemId = singleRecurringLineItemId(snapshot.cart.line_items, 'Quote.cancelSubscription');
    }
    return cancelSubscription(await actingOf(this), {
      checkoutId: targetId,
      lineItemId,
      ...(options.content ? {content: options.content} : {}),
    });
  }
}

/**
 * The authorized answer of `Quote.checkout`, for the caller of the client that asked. Extends `Quote` and names
 * the authorized checkout, so `get`, `emitCharge`, `chargeStep`, `updatePricing`, `close`, `withReceipt`, `cancel`,
 * `reverse`, `updateReceipt`, and `cancelSubscription` all run directly on this handle as that caller.
 */
export class PaidCheckout extends Quote {
  readonly paid = true;
  readonly caller: CallerIdentity;
  readonly customerId?: string;
  readonly mandate: OpenPaymentMandate;
  readonly paymentReceipt: PaymentReceiptMandate;
  readonly buyer: BuyerInfo | null;
  /** The admission state of the authorization window when this call authorized the checkout, else `null`. */
  readonly authorization: AuthorizationSummary | null;
  readonly #initialCheckout: Checkout;

  constructor(fields: PaidCheckoutFields) {
    super(fields.checkout);
    this.caller = fields.caller;
    if (fields.customerId !== undefined) this.customerId = fields.customerId;
    this.mandate = fields.mandate;
    this.paymentReceipt = fields.paymentReceipt;
    this.buyer = fields.buyer;
    this.authorization = fields.authorization;
    this.#initialCheckout = fields.checkout;
  }

  /** The active quote identifier. */
  override get quoteId(): string {
    return super.quoteId ?? this.#initialCheckout.quoteId;
  }

  /** The active checkout identifier. */
  override get checkoutId(): string {
    return super.checkoutId ?? this.#initialCheckout.checkoutId;
  }

  /** The authorized `Checkout` snapshot, reflecting updates from `get`, `updatePricing`, `close`, `cancel`, or `reverse`. */
  override get snapshot(): Checkout {
    return super.snapshot ?? this.#initialCheckout;
  }
}

