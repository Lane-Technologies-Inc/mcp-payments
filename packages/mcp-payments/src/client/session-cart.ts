/**
 * @file `BillingSession`, the unified swappable billing-session and checkout resource handle (`sessionId`,
 * `checkoutId`, `snapshot`, `setSessionId`, `setCheckoutId`, `add`, `remove`, `clear`, `items`, `status`, `start`,
 * `get`, `emitCharge`, `chargeStep`, `updatePricing`, `close`, `withReceipt`, `cancel`, `reverse`, `updateReceipt`,
 * `cancelSubscription`), `PaidCheckout`, `PaymentNotAdmitted`, `getCheckout`, `closeWithRetry`, and stateless session
 * resolution (`BillingSessionRef`, `BillingSessionTarget`, `ResolveBillingSession`, `BillingSessionSelector`,
 * `resolveBillingSessionTarget`, `resolveBillingSessionHandle`).
 */

import {BillingSessionSnapshot, type VariablePriceAdjustment} from '../line-items/cart.js';
import {lineFields, type LineItemInput} from '../line-items/line-items.js';
import {Checkout} from '../checkout/checkout.js';
import type {StartBillingSessionOptions} from '../checkout/handoff.js';
import {ACTOR, callerToProto, type CallerIdentity} from '../checkout/identities.js';
import type {SavedCard} from '../checkout/payment-methods.js';
import {HandoffStatus, RecordStatus} from '../definitions.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import {readHeader, retryableStatus, type HeaderRecord, type McpToolResult} from '../lib/common.js';
import type {CheckoutState} from '../lib/proto.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {ChargeUsageInput, PaymentReceiptMandate} from '../mandates/receipts.js';
import {UNSIGNABLE_PRICE_ID} from '../mandates/prepared.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {
  ActorClient,
  actingOf,
  answered,
  callerOf,
  deriveActor,
  okRefused,
  statusRefused,
  type Acting,
  type ActingCaller,
} from './base.js';
import {
  emitCharge,
  type BillingRecordedResult,
  type CheckoutChargeOptions,
  type EmitChargeResult,
} from './charges.js';
import {updatePricing, type UpdatePricingOptions, type UpdatePricingResult} from './pricing.js';
import {
  startBillingSession,
  type BillingSessionNotAdmitted,
  type PaidCheckoutFields,
} from './require-payment.js';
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

/** A billing session start, charge, or pricing update outcome that was not admitted, carrying the MCP result to return to the agent. */
export type PaymentFailure = BillingSessionNotAdmitted | ChargeNotAdmitted | PricingUpdateNotAdmitted;

/** Normalized non-admitted payment status exposed on `PaymentNotAdmitted.status`. */
export type PaymentNotAdmittedStatus = ChargeNotAdmitted['status'] | PricingUpdateNotAdmitted['status'];

function failureStatus(outcome: PaymentFailure): PaymentNotAdmittedStatus {
  if ('status' in outcome) return outcome.status;
  return outcome.stage === 'handoff' ? HandoffStatus.PaymentRequired : RecordStatus.Refused;
}

/**
 * The signal thrown by `ctx.startBillingSession`, `emitCharge`, `chargeStep`, `billFixedLines`, or `updatePricing`
 * when the billing session or authorization window does not admit the operation: buyer approval is needed
 * (`payment_required`), buyer reauthorization is needed (`reauthorization_required`), or Lane refused it (`refused`).
 * `status` names which, `result` is the MCP result to answer, and `outcome` (aliased as `charge`) is the full result
 * object. `lane.tool` and `lane.paidTool` catch this error and answer `result`.
 */
export class PaymentNotAdmitted extends Error {
  readonly status: PaymentNotAdmittedStatus;
  readonly result: McpToolResult;
  readonly outcome: PaymentFailure;
  readonly charge: PaymentFailure;

  constructor(outcome: PaymentFailure) {
    const status = failureStatus(outcome);
    super(`payment was not admitted: ${status}`);
    this.name = 'PaymentNotAdmitted';
    this.status = status;
    this.result = outcome.response;
    this.outcome = outcome;
    this.charge = outcome;
  }
}

/** The lifecycle state of a `BillingSession`, derived from the session and its freezing checkout when present. */
export type BillingSessionStatusState = 'open' | CheckoutState;

/** Combined snapshot of a `BillingSession` and, once frozen, the `Checkout` that froze it. */
export type BillingSessionStatus = {
  readonly sessionId: string;
  readonly status: BillingSessionStatusState;
  readonly session: BillingSessionSnapshot;
  readonly checkout: Checkout | null;
};

/** Structured reference to a `BillingSession` by `sessionId`, `checkoutId`, and/or `Checkout` snapshot. */
export type BillingSessionRef = {
  sessionId?: string;
  checkoutId?: string;
  checkout?: Checkout;
};

/** Any billing session reference accepted by client binders, wrapper selectors, config resolvers, and handle setters. */
export type BillingSessionTarget = string | Checkout | BillingSession | BillingSessionRef;

/** Resolves the default billing session target or handle for a stateless tool call from the request context and tool arguments. */
export type ResolveBillingSession<Ctx = unknown> = (
  ctx: Ctx,
  args?: unknown,
) => BillingSessionTarget | null | undefined | Promise<BillingSessionTarget | null | undefined>;

/**
 * Per-tool billing session selector: `true` to use `config.resolveBillingSession` (or automatic MCP session/argument
 * resolution when unset), a static `BillingSessionTarget`, or a per-call resolver function that assigns or picks which
 * billing session to use.
 */
export type BillingSessionSelector<Args, Ctx> =
  | true
  | BillingSessionTarget
  | ((args: Args, extra: Ctx) => BillingSessionTarget | null | undefined | Promise<BillingSessionTarget | null | undefined>);

/** The options of a `BillingSession` call that changes the session: an idempotency key and a reason. */
export type ClearBillingSessionOptions = {
  /** Merchant-set key: a repeat of a call with the same key is one session event. Omit it and every call is a new event. */
  idempotencyKey?: string;
  reason?: string;
};

/**
 * The options of `BillingSession.add`: one line item (catalog `lineItemId`, inline `item`, or ad-hoc `id`/`title`)
 * with its price. `quantity` defaults to 1.
 */
export type AddLineItemOptions = ClearBillingSessionOptions &
  LineItemInput & {
    tool?: string;
  };

/** The options of `BillingSession.remove`; without `quantity`, the whole line goes. */
export type RemoveLineItemOptions = ClearBillingSessionOptions & {
  lineItemId: string;
  quantity?: number;
};

/** Options for `BillingSession.start`: every `StartBillingSessionOptions` field except `sessionId`. */
export type BillingSessionStartOptions<Args = unknown> = Omit<StartBillingSessionOptions<Args>, 'sessionId'>;

/** Options for `BillingSession.emitCharge`: every checkout charge field except `checkoutId` and `sessionId`. */
export type BillingSessionChargeOptions = Omit<CheckoutChargeOptions, 'checkoutId' | 'sessionId'>;

/**
 * Options for `BillingSession.updatePricing`: submit or adjust variable line item prices (via `lineItems`, or
 * shorthand `quoteCents` / `estimatedUnits` with optional `lineItemId`), or update a budget-only checkout's
 * `predictedBudgetCents` or `budgetCents`, without emitting a billing event.
 */
export type BillingSessionPricingOptions = Omit<UpdatePricingOptions, 'checkoutId'> & {
  /** Shorthand variable line item id when passing `quoteCents` or `estimatedUnits` directly; defaults to the single variable line item. */
  lineItemId?: string;
  /** Shorthand updated price estimate in integer cents for one variable line item. */
  quoteCents?: number;
  /** Shorthand updated estimated unit quantity for one rated variable line item. */
  estimatedUnits?: string;
};

/** Options for `BillingSession.close` and `BillingSession.withReceipt`: optional `orderId` defaults to `ord_<checkoutId>`. */
export type BillingSessionCloseOptions = Omit<CloseCheckoutOptions, 'checkoutId' | 'orderId'> & {
  orderId?: string;
};

/** Options for `BillingSession.cancel`: optional cancellation reason and custom tool output content. */
export type BillingSessionCancelOptions = Omit<CancelCheckoutOptions, 'checkoutId'>;

/** Options for `BillingSession.reverse`: optional partial amount, idempotency key, reason, and custom tool output content. */
export type BillingSessionReverseOptions = Omit<ReverseCheckoutOptions, 'checkoutId'>;

/** Input for `BillingSession.updateReceipt`: delivery `proofHash` with optional metadata and customer id. */
export type BillingSessionReceiptInput = Omit<UpdateReceiptInput, 'checkoutId'>;

/** Options for `BillingSession.cancelSubscription`: optional `lineItemId` (defaults to the single recurring line) and content. */
export type BillingSessionCancelSubscriptionOptions = Omit<CancelSubscriptionOptions, 'checkoutId' | 'lineItemId'> & {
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

/** Normalized init target for constructing a `BillingSession`. */
type ParsedSessionInit = {
  readonly sessionId?: string;
  readonly checkoutId?: string;
  readonly snapshot?: Checkout;
};

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseSessionId(sessionId: string, caller: string): string {
  const trimmed = nonEmptyString(sessionId);
  if (!trimmed) throw new TypeError(`${caller} requires a non-empty sessionId`);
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

function parseSessionInit(target: string | Checkout | BillingSessionRef, caller: string): ParsedSessionInit {
  if (typeof target === 'string') {
    return {sessionId: parseSessionId(target, caller)};
  }
  if (target instanceof Checkout) {
    const parsed = parseCheckoutTarget(target, caller);
    const sessionId = nonEmptyString(target.sessionId) ?? undefined;
    return {sessionId, checkoutId: parsed.checkoutId, snapshot: parsed.snapshot};
  }
  if (!target || typeof target !== 'object') {
    throw new TypeError(`${caller} requires a non-empty sessionId, Checkout, or {sessionId, checkoutId, checkout}`);
  }
  const sessionId = target.sessionId !== undefined ? parseSessionId(target.sessionId, caller) : undefined;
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
  const resolvedSessionId = sessionId ?? (snapshot ? (nonEmptyString(snapshot.sessionId) ?? undefined) : undefined);
  if (!resolvedSessionId && !checkoutId) {
    throw new TypeError(`${caller} requires at least one of sessionId, checkoutId, or checkout`);
  }
  return {
    ...(resolvedSessionId ? {sessionId: resolvedSessionId} : {}),
    ...(checkoutId ? {checkoutId} : {}),
    ...(snapshot ? {snapshot} : {}),
  };
}

function sessionCaller(on: ActingCaller): Extract<ActingCaller, {ok: true}> {
  if (!on.ok) throw Object.assign(new TypeError(`${on.errorCode}: ${on.message}`), {code: on.errorCode});
  return on;
}

const write = (
  sessionId: string,
  caller: Extract<ActingCaller, {ok: true}>['caller'],
  options: ClearBillingSessionOptions,
) => ({
  cartId: sessionId,
  caller: callerToProto(caller),
  idempotencyKey: options.idempotencyKey,
  reason: options.reason,
});

function isBillingSessionRef(value: unknown): value is BillingSessionRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return 'sessionId' in r || 'checkoutId' in r || 'checkout' in r;
}

function normalizeBillingSessionTarget(value: unknown): BillingSessionTarget | null {
  if (value instanceof BillingSession || value instanceof Checkout) return value;
  const asString = nonEmptyString(value);
  if (asString) return asString;
  if (isBillingSessionRef(value)) {
    const sessionId = nonEmptyString(value.sessionId) ?? undefined;
    const checkoutId = nonEmptyString(value.checkoutId) ?? undefined;
    const checkout = value.checkout instanceof Checkout ? value.checkout : undefined;
    if (!sessionId && !checkoutId && !checkout) return null;
    return {
      ...(sessionId ? {sessionId} : {}),
      ...(checkoutId ? {checkoutId} : {}),
      ...(checkout ? {checkout} : {}),
    };
  }
  return null;
}

function readHeaderValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const raw = readHeader(headers as HeaderRecord, name);
  return nonEmptyString(Array.isArray(raw) ? raw[0] : raw);
}

function extractMcpSessionId(extra: unknown): string | null {
  if (!extra || typeof extra !== 'object') return null;
  const e = extra as {
    sessionId?: unknown;
    session?: {sessionId?: unknown; id?: unknown};
    requestInfo?: {headers?: unknown};
    req?: {raw?: {headers?: unknown}; headers?: unknown};
    http?: {headers?: unknown};
  };
  return (
    nonEmptyString(e.sessionId) ??
    nonEmptyString(e.session?.sessionId) ??
    nonEmptyString(e.session?.id) ??
    readHeaderValue(e.requestInfo?.headers, 'mcp-session-id') ??
    readHeaderValue(e.req?.raw?.headers, 'mcp-session-id') ??
    readHeaderValue(e.req?.headers, 'mcp-session-id') ??
    readHeaderValue(e.http?.headers, 'mcp-session-id')
  );
}

function extractArgSessionId(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const record = args as {session_id?: unknown; sessionId?: unknown};
  return nonEmptyString(record.session_id) ?? nonEmptyString(record.sessionId);
}

function extractArgCheckoutId(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const record = args as {checkout_id?: unknown; checkoutId?: unknown};
  return nonEmptyString(record.checkout_id) ?? nonEmptyString(record.checkoutId);
}

/**
 * Resolves a billing session target for a stateless tool call with fail-closed authority:
 * - An explicit call override wins outright.
 * - A per-tool `billingSession` selector (function, literal id, `Checkout`, `BillingSessionRef`, or `BillingSession`
 *   handle) is authoritative and never falls through to `config.resolveBillingSession`, tool args, or `Mcp-Session-Id`.
 * - Otherwise, `createLanePayments({resolveBillingSession})` is authoritative when configured.
 * - Only when neither is configured does resolution read `args.session_id` / `args.sessionId`, `Mcp-Session-Id`, and
 *   `args.checkout_id` / `args.checkoutId`.
 */
export async function resolveBillingSessionTarget<Args, Ctx>(input: {
  explicit?: BillingSessionTarget;
  toolSelector?: BillingSessionSelector<Args, Ctx>;
  configResolver?: ResolveBillingSession<Ctx>;
  args: Args;
  extra: Ctx;
}): Promise<BillingSessionTarget | null> {
  if (input.explicit !== undefined) {
    return normalizeBillingSessionTarget(input.explicit);
  }
  if (typeof input.toolSelector === 'function') {
    return normalizeBillingSessionTarget(await input.toolSelector(input.args, input.extra));
  }
  if (input.toolSelector !== undefined && input.toolSelector !== true) {
    return normalizeBillingSessionTarget(input.toolSelector);
  }
  if (input.configResolver) {
    return normalizeBillingSessionTarget(await input.configResolver(input.extra, input.args));
  }
  const sessionId = extractArgSessionId(input.args) ?? extractMcpSessionId(input.extra);
  const checkoutId = extractArgCheckoutId(input.args);
  if (sessionId && checkoutId) return {sessionId, checkoutId};
  if (sessionId) return sessionId;
  if (checkoutId) return {checkoutId};
  return null;
}

/**
 * Resolves a `BillingSession` handle for a stateless tool call. Preserves the identity of an already-constructed
 * `BillingSession` so swaps via `setSessionId` / `setCheckoutId` remain visible to client code; wraps a resolved
 * string id, `Checkout`, or `BillingSessionRef` with `bind`.
 */
export async function resolveBillingSessionHandle<Args, Ctx>(input: {
  explicit?: BillingSessionTarget;
  toolSelector?: BillingSessionSelector<Args, Ctx>;
  configResolver?: ResolveBillingSession<Ctx>;
  args: Args;
  extra: Ctx;
  bind: (target: string | Checkout | BillingSessionRef) => BillingSession;
}): Promise<BillingSession | null> {
  const target = await resolveBillingSessionTarget(input);
  if (!target) return null;
  return target instanceof BillingSession ? target : input.bind(target);
}

/** Answers the checkout as it is stored now, or null when it is missing, is not the caller's, or there is no caller. */
export async function getCheckout(on: Acting, checkoutId: string): Promise<Checkout | null> {
  if (!on.ok) return null;
  const res = await on.client.rpc.checkout.getCheckout({checkoutId, actor: ACTOR.toProto(on.actor)});
  const {checkout} = answered(res.outcome).value;
  return checkout ? Checkout.fromProto(checkout, 'checkout') : null;
}

async function addLine(
  on: ActingCaller,
  sessionId: string,
  options: AddLineItemOptions,
): Promise<BillingSessionSnapshot> {
  if (options.lineItemId === undefined && options.item === undefined && options.id === undefined) {
    throw new TypeError('BillingSession.add requires lineItemId, item, or id');
  }
  const quantity = options.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new RangeError('BillingSession.add quantity must be a positive integer');
  }
  const {client, caller} = sessionCaller(on);
  if (client.clientSigning && options.priceId !== undefined) throw new TypeError(UNSIGNABLE_PRICE_ID);
  const res = await client.rpc.cart.addCartLine({...write(sessionId, caller, options), ...lineFields(options), tool: options.tool});
  return BillingSessionSnapshot.fromProto(answered(res.outcome).value);
}

async function removeLine(
  on: ActingCaller,
  sessionId: string,
  options: RemoveLineItemOptions,
): Promise<BillingSessionSnapshot> {
  const lineItemId = options.lineItemId?.trim();
  if (!lineItemId) {
    throw new TypeError('BillingSession.remove requires a non-empty lineItemId');
  }
  if (options.quantity !== undefined && (!Number.isInteger(options.quantity) || options.quantity < 1)) {
    throw new RangeError('BillingSession.remove quantity must be a positive integer');
  }
  const {client, caller} = sessionCaller(on);
  const res = await client.rpc.cart.removeCartLine({...write(sessionId, caller, options), lineItemId, quantity: options.quantity});
  return BillingSessionSnapshot.fromProto(answered(res.outcome).value);
}

async function clearSession(
  on: ActingCaller,
  sessionId: string,
  options: ClearBillingSessionOptions,
): Promise<BillingSessionSnapshot> {
  const {client, caller} = sessionCaller(on);
  return BillingSessionSnapshot.fromProto(
    answered((await client.rpc.cart.clearCart(write(sessionId, caller, options))).outcome).value,
  );
}

async function sessionItems(on: ActingCaller, sessionId: string): Promise<BillingSessionSnapshot> {
  const {client, caller} = sessionCaller(on);
  return BillingSessionSnapshot.fromProto(
    answered((await client.rpc.cart.getCart({cartId: sessionId, caller: callerToProto(caller)})).outcome).value,
  );
}

async function sessionStatus(on: ActingCaller, sessionId: string): Promise<BillingSessionStatus> {
  const {client, caller} = sessionCaller(on);
  const session = BillingSessionSnapshot.fromProto(
    answered((await client.rpc.cart.getCart({cartId: sessionId, caller: callerToProto(caller)})).outcome).value,
  );
  if (!session.frozenFor) {
    return {sessionId, status: 'open', session, checkout: null};
  }
  const res = await client.rpc.checkout.getCheckout({checkoutId: session.frozenFor, actor: ACTOR.toProto(caller)});
  const {checkout: protoCheckout} = answered(res.outcome).value;
  const checkout = protoCheckout ? Checkout.fromProto(protoCheckout, 'checkout') : null;
  return {
    sessionId,
    status: checkout ? checkout.state : 'awaiting_approval',
    session,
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
 * Resolves `BillingSessionPricingOptions` shorthand (`lineItemId`, `quoteCents`, `estimatedUnits`) into the wire
 * `lineItems` adjustment array, loading the checkout snapshot via `loadSnapshot` if needed.
 */
export async function resolvePricingOptions(
  callerLabel: string,
  options: BillingSessionPricingOptions,
  loadSnapshot: () => Promise<Checkout | null>,
): Promise<Omit<UpdatePricingOptions, 'checkoutId'>> {
  const {lineItemId, quoteCents, estimatedUnits, lineItems: explicitAdjustments, ...rest} = options;
  let lineItems: readonly VariablePriceAdjustment[] | undefined = explicitAdjustments;
  if (quoteCents !== undefined || estimatedUnits !== undefined || lineItemId !== undefined) {
    if (explicitAdjustments !== undefined) {
      throw new TypeError(`${callerLabel} takes either lineItems or shorthand quoteCents/estimatedUnits, not both`);
    }
    let targetId = lineItemId;
    if (targetId === undefined) {
      const snapshot = await loadSnapshot();
      const variableLines = (snapshot?.cart.line_items ?? []).filter((l) => l.price.type === 'variable');
      if (variableLines.length === 1) {
        targetId = variableLines[0]!.id;
      } else if (variableLines.length === 0) {
        throw new TypeError(`${callerLabel} has no variable line items; pass predictedBudgetCents for budget-only checkouts`);
      } else {
        throw new TypeError(`${callerLabel} has multiple variable line items; pass lineItemId or lineItems`);
      }
    }
    lineItems = [
      {
        lineItemId: targetId,
        ...(quoteCents !== undefined ? {quoteCents} : {}),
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

/** Closes a `BillingSession` checkout with bounded retries on `store_conflict` and transient HTTP statuses. */
export async function closeWithRetry(
  session: BillingSession,
  options: BillingSessionCloseOptions,
): Promise<CloseCheckoutResult> {
  let attempt = 0;
  for (;;) {
    try {
      const closed = await session.close(options);
      if (closed.ok || closed.errorCode !== 'store_conflict' || attempt >= CLOSE_RETRY_DELAYS_MS.length) {
        return closed;
      }
    } catch (err) {
      const transient = err instanceof LaneManagedApiError && retryableStatus(err.status);
      if (!transient || attempt >= CLOSE_RETRY_DELAYS_MS.length) throw err;
    }
    const delayMs = CLOSE_RETRY_DELAYS_MS[attempt]!;
    attempt++;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/**
 * Unified resource handle for a billing session across its full lifecycle, bound to an actor (`CallerClient` or
 * `MerchantClient`). Before freeze, it stages line items (`add`, `remove`, `clear`, `items`, `status`) and opens
 * buyer approval (`start`); after freeze (or when constructed directly for an existing `checkoutId` / `Checkout`), it
 * reads, bills, reprices, and settles the checkout (`get`, `emitCharge`, `chargeStep`, `updatePricing`, `close`,
 * `withReceipt`, `cancel`, `reverse`, `updateReceipt`, `cancelSubscription`). Both `sessionId` and `checkoutId` can be
 * swapped in place via `setSessionId` and `setCheckoutId`.
 */
export class BillingSession extends ActorClient {
  #sessionId?: string;
  #checkoutId?: string;
  #snapshot?: Checkout;

  constructor(target: string | Checkout | BillingSessionRef) {
    super();
    const parsed = parseSessionInit(target, 'BillingSession');
    this.#sessionId = parsed.sessionId;
    this.#checkoutId = parsed.checkoutId;
    this.#snapshot = parsed.snapshot;
  }

  /** The active billing session identifier targeted by pre-freeze and session-scoped operations, or `null` when bound only to a `checkoutId`. */
  get sessionId(): string | null {
    return this.#sessionId ?? null;
  }

  /** The active checkout identifier targeted by post-freeze operations, or `null` while the session is open and unfrozen. */
  get checkoutId(): string | null {
    return this.#checkoutId ?? null;
  }

  /** The most recently observed `Checkout` snapshot for the current `checkoutId`, or `null` when not yet loaded. */
  get snapshot(): Checkout | null {
    return this.#snapshot ?? null;
  }

  /**
   * Swaps the billing session identifier targeted by this handle in place and returns `this`. Switching to a different
   * `sessionId` clears any cached `checkoutId` and `snapshot` from the previous session.
   */
  setSessionId(sessionId: string): this {
    const next = parseSessionId(sessionId, 'BillingSession.setSessionId');
    if (next !== this.#sessionId) {
      this.#sessionId = next;
      this.#checkoutId = undefined;
      this.#snapshot = undefined;
    }
    return this;
  }

  /**
   * Swaps the checkout targeted by this handle in place and returns `this`. Passing a new string id clears any cached
   * snapshot from the previous checkout; passing a `Checkout` updates `checkoutId`, `snapshot`, and `sessionId` (when
   * present on the checkout).
   */
  setCheckoutId(target: string | Checkout): this {
    const parsed = parseCheckoutTarget(target, 'BillingSession.setCheckoutId');
    const changed = parsed.checkoutId !== this.#checkoutId;
    this.#checkoutId = parsed.checkoutId;
    if (parsed.snapshot !== undefined) {
      this.#snapshot = parsed.snapshot;
      const checkoutSessionId = nonEmptyString(parsed.snapshot.sessionId);
      if (checkoutSessionId) this.#sessionId = checkoutSessionId;
    } else if (changed) {
      this.#snapshot = undefined;
    }
    return this;
  }

  #requireSessionId(method: string): string {
    if (!this.#sessionId) {
      throw new TypeError(`BillingSession.${method} requires a sessionId; call setSessionId first`);
    }
    return this.#sessionId;
  }

  async #resolveCheckoutId(method: string): Promise<string | null> {
    if (this.#checkoutId) return this.#checkoutId;
    const sessionId = this.#requireSessionId(method);
    const snapshot = await this.items();
    if (!snapshot.frozenFor) return null;
    if (this.#sessionId === sessionId && !this.#checkoutId) {
      this.#checkoutId = snapshot.frozenFor;
    }
    return snapshot.frozenFor;
  }

  #unfrozenMessage(): string {
    return `billing session "${this.#sessionId ?? ''}" has no checkout yet`;
  }

  #rememberCheckout(targetId: string, checkout: Checkout): void {
    if (this.#checkoutId === targetId && checkout.checkoutId === targetId) {
      this.#snapshot = checkout;
      const sid = nonEmptyString(checkout.sessionId);
      if (sid && !this.#sessionId) this.#sessionId = sid;
    }
  }

  /**
   * Adds one line item and answers the billing session snapshot. A line item whose id the session already holds merges
   * into it at the same price type, terms and unit price. Throws `ap2_cart_lines_conflict` for a line item of that id
   * at any other price, `ap2_cart_frozen` on a frozen session and `ap2_line_item_unavailable` on an unknown line item.
   */
  async add(options: AddLineItemOptions): Promise<BillingSessionSnapshot> {
    return addLine(await callerOf(this), this.#requireSessionId('add'), options);
  }

  /**
   * Removes a quantity of one line item, or the whole line when `quantity` is absent or covers the line, and answers
   * the billing session snapshot. Throws `ap2_cart_lines_conflict` for a partial remove that leaves an amount that is
   * not whole cents, and `ap2_cart_frozen` on a frozen session.
   */
  async remove(options: RemoveLineItemOptions): Promise<BillingSessionSnapshot> {
    return removeLine(await callerOf(this), this.#requireSessionId('remove'), options);
  }

  /** Removes every line item of the billing session and answers the empty snapshot. Throws `ap2_cart_frozen` on a frozen session. */
  async clear(options: ClearBillingSessionOptions = {}): Promise<BillingSessionSnapshot> {
    return clearSession(await callerOf(this), this.#requireSessionId('clear'), options);
  }

  /** Answers the billing session snapshot: its line items, what it is due now and its predicted budget. */
  async items(): Promise<BillingSessionSnapshot> {
    return sessionItems(await callerOf(this), this.#requireSessionId('items'));
  }

  /**
   * Answers the combined status of this billing session (`open`, `awaiting_approval`, `authorized`, `closed`, or
   * `cancelled`), its `BillingSessionSnapshot`, and its `Checkout` when frozen. Caches the freezing checkout on this
   * handle when present.
   */
  async status(): Promise<BillingSessionStatus> {
    if (!this.#sessionId && this.#checkoutId) {
      await this.get();
    }
    const targetSessionId = this.#requireSessionId('status');
    const st = await sessionStatus(await callerOf(this), targetSessionId);
    if (st.checkout && this.#sessionId === targetSessionId) {
      this.#checkoutId = st.checkout.checkoutId;
      this.#snapshot = st.checkout;
    }
    return st;
  }

  /**
   * Starts or resumes buyer authorization for this billing session. On authorization, binds the opened checkout onto
   * this handle in place and answers the `PaidCheckout` (`BillingSession`); otherwise answers the handoff or refusal.
   */
  async start<Args = unknown>(options: BillingSessionStartOptions<Args> = {}): Promise<StartBillingSessionResult> {
    const targetSessionId = this.#requireSessionId('start');
    const res = await startBillingSession(
      await callerOf(this),
      {...options, sessionId: targetSessionId},
      (fields) => deriveActor(this, new PaidCheckout(fields)),
    );
    if (res.paid && this.#sessionId === targetSessionId) {
      this.#checkoutId = res.checkoutId;
      this.#snapshot = res.checkout;
    }
    return res;
  }

  /**
   * Reads the checkout of this billing session from the processor, caches the snapshot and identifiers on this handle,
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
   * Bills one line (fixed, variable, budget-only, or recurring subscription) on this billing session. Uses the cached
   * snapshot when present so recurring lines route directly to `EmitSubscription` in one RPC.
   */
  async emitCharge(options: BillingSessionChargeOptions = {}): Promise<EmitChargeResult> {
    if (this.#checkoutId) {
      const targetId = this.#checkoutId;
      return emitCharge(
        await actingOf(this),
        {...options, checkoutId: targetId},
        {
          checkout: this.#snapshot,
          onCheckout: (fetched) => this.#rememberCheckout(targetId, fetched),
        },
      );
    }
    const sessionId = this.#requireSessionId('emitCharge');
    const res = await emitCharge(await actingOf(this), {...options, sessionId});
    if (res.status === RecordStatus.Recorded && res.kind === 'charge' && this.#sessionId === sessionId && !this.#checkoutId) {
      this.#checkoutId = res.receipt.checkout_id;
    }
    return res;
  }

  /**
   * Runs one metered work unit paired with a deterministic idempotency key (`${checkoutId}:${stepId}` or
   * `${sessionId}:${stepId}`). Bills before running `work` by default so an over-budget or unapproved step never runs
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
      throw new TypeError('BillingSession.chargeStep requires a non-empty stepId');
    }
    const prefix = this.#checkoutId ?? this.#sessionId;
    if (!prefix) {
      throw new TypeError('BillingSession.chargeStep requires an active checkoutId or sessionId');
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
      const res = await this.emitCharge({
        ...(defaultLineItemId !== undefined ? {lineItemId: defaultLineItemId} : {}),
        ...(opts.amountCents !== undefined ? {amountCents: opts.amountCents} : {}),
        ...(opts.usage !== undefined ? {usage: opts.usage} : {}),
        ...(opts.discountCents !== undefined ? {discountCents: opts.discountCents} : {}),
        ...(opts.reason ? {reason: opts.reason} : {}),
        ...(opts.follows ? {follows: opts.follows} : {}),
        idempotencyKey,
      });
      if (res.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(res);
      return res;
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

  /** Submits or adjusts variable line item prices or budget estimates on this billing session without emitting a billing event. */
  async updatePricing(options: BillingSessionPricingOptions = {}): Promise<UpdatePricingResult> {
    const targetId = await this.#resolveCheckoutId('updatePricing');
    if (!targetId) return statusRefused('ap2_mandate_missing', this.#unfrozenMessage());
    const resolved = await resolvePricingOptions('BillingSession.updatePricing', options, async () =>
      this.#snapshot?.checkoutId === targetId ? this.#snapshot : this.get(),
    );
    const res = await updatePricing(await actingOf(this), {...resolved, checkoutId: targetId});
    if (res.status === 'updated') this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Closes this billing session checkout with order confirmation and optional delivery proof. `orderId` defaults to `ord_<checkoutId>`. */
  async close(options: BillingSessionCloseOptions = {}): Promise<CloseCheckoutResult> {
    const targetId = await this.#resolveCheckoutId('close');
    if (!targetId) return okRefused('ap2_mandate_missing', this.#unfrozenMessage());
    const orderId = options.orderId !== undefined ? options.orderId : `ord_${targetId}`;
    const res = await closeCheckout(await actingOf(this), {...options, checkoutId: targetId, orderId});
    if (res.ok) this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Closes this billing session checkout and answers its MCP tool result; a refusal throws an `Error` with `code`. */
  async withReceipt(options: BillingSessionCloseOptions = {}): Promise<McpToolResult> {
    const closed = await this.close(options);
    if (!closed.ok) throw Object.assign(new Error(`${closed.errorCode}: ${closed.message}`), {code: closed.errorCode});
    return closed.result;
  }

  /** Cancels this billing session checkout and releases its authorization hold. */
  async cancel(options: BillingSessionCancelOptions = {}): Promise<CancelCheckoutResult> {
    const targetId = await this.#resolveCheckoutId('cancel');
    if (!targetId) return okRefused('ap2_mandate_missing', this.#unfrozenMessage());
    const res = await cancelCheckout(await actingOf(this), {...options, checkoutId: targetId});
    if (res.ok) this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Reverses or refunds this closed billing session checkout (full or partial). */
  async reverse(options: BillingSessionReverseOptions = {}): Promise<ReverseCheckoutResult> {
    const targetId = await this.#resolveCheckoutId('reverse');
    if (!targetId) return okRefused('ap2_mandate_missing', this.#unfrozenMessage());
    const res = await reverseCheckout(await actingOf(this), {...options, checkoutId: targetId});
    if (res.ok) this.#rememberCheckout(targetId, res.checkout);
    return res;
  }

  /** Attests delivery with `proofHash` on this closed billing session checkout. */
  async updateReceipt(input: BillingSessionReceiptInput): Promise<UpdateReceiptResult> {
    const targetId = await this.#resolveCheckoutId('updateReceipt');
    if (!targetId) {
      throw Object.assign(new Error(`ap2_mandate_missing: ${this.#unfrozenMessage()}`), {code: 'ap2_mandate_missing'});
    }
    return updateReceipt(await actingOf(this), {...input, checkoutId: targetId});
  }

  /**
   * Stops the subscription of one recurring line item on this billing session checkout. When `options.lineItemId` is
   * omitted, resolves the single recurring line item from the cached or freshly read checkout snapshot.
   */
  async cancelSubscription(options: BillingSessionCancelSubscriptionOptions = {}): Promise<CancelSubscriptionResult> {
    const targetId = await this.#resolveCheckoutId('cancelSubscription');
    if (!targetId) return okRefused('ap2_mandate_missing', this.#unfrozenMessage());
    let lineItemId: string;
    if (options.lineItemId !== undefined) {
      lineItemId = options.lineItemId;
    } else {
      const snapshot = this.#snapshot?.checkoutId === targetId ? this.#snapshot : await this.get();
      if (!snapshot) {
        throw new TypeError(`BillingSession.cancelSubscription could not load checkout "${targetId}"; pass lineItemId`);
      }
      lineItemId = singleRecurringLineItemId(snapshot.cart.line_items, 'BillingSession.cancelSubscription');
    }
    return cancelSubscription(await actingOf(this), {
      checkoutId: targetId,
      lineItemId,
      ...(options.content ? {content: options.content} : {}),
    });
  }
}

/**
 * The authorized answer of `startBillingSession` and `BillingSession.start`, for the caller of the client that asked.
 * Extends `BillingSession`, so `sessionId`, `checkoutId`, `setSessionId`, `setCheckoutId`, `get`, `emitCharge`,
 * `chargeStep`, `updatePricing`, `close`, `withReceipt`, `cancel`, `reverse`, `updateReceipt`, and `cancelSubscription`
 * all run directly on this handle as that caller.
 */
export class PaidCheckout extends BillingSession {
  readonly paid = true;
  readonly caller: CallerIdentity;
  readonly customerId?: string;
  readonly mandate: OpenPaymentMandate;
  readonly paymentReceipt: PaymentReceiptMandate;
  readonly paymentMethod?: SavedCard;
  readonly buyer: BuyerInfo | null;
  readonly #initialCheckout: Checkout;

  constructor(fields: PaidCheckoutFields) {
    super(fields.checkout);
    this.caller = fields.caller;
    if (fields.customerId !== undefined) this.customerId = fields.customerId;
    this.mandate = fields.mandate;
    this.paymentReceipt = fields.paymentReceipt;
    if (fields.paymentMethod !== undefined) this.paymentMethod = fields.paymentMethod;
    this.buyer = fields.buyer;
    this.#initialCheckout = fields.checkout;
  }

  /** The active billing session identifier. */
  override get sessionId(): string {
    return super.sessionId ?? this.#initialCheckout.sessionId;
  }

  /** The active checkout identifier. */
  override get checkoutId(): string {
    return super.checkoutId ?? this.#initialCheckout.checkoutId;
  }

  /** The authorized `Checkout` snapshot, reflecting updates from `get`, `updatePricing`, `close`, `cancel`, `reverse`, or `setCheckoutId`. */
  get checkout(): Checkout {
    return this.snapshot ?? this.#initialCheckout;
  }
}

/**
 * The answer of `startBillingSession` and `BillingSession.start`, discriminated by `paid` and `stage`: the handoff to
 * return to the agent, a refusal with its MCP error result, or a `PaidCheckout` (`BillingSession`) with the verified
 * mandate and receipt.
 */
export type StartBillingSessionResult = BillingSessionNotAdmitted | PaidCheckout;
