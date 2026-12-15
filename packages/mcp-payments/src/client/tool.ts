/**
 * @file `tool`, the flexible MCP tool wrapper that `lane.tool` answers. Lets any stateless MCP tool manage a swappable
 * `BillingSession`, stage line items onto a session (`emitLineItem`), open or resume payment authorization on demand
 * (`startBillingSession`), run metered loops with deterministic idempotency keys (`chargeStep`), emit charges or
 * recurring subscriptions (`emitCharge` / `emitCharges`), adjust variable pricing (`updatePricing`), and settle
 * (`close`, `cancel`, `reverse`, `updateReceipt`, `cancelSubscription`). Plain string and JSON returns are
 * automatically wrapped into `McpToolResult`.
 */

import type {BillingSessionSnapshot} from '../line-items/cart.js';
import type {Checkout} from '../checkout/checkout.js';
import {computeProofHash} from '../checkout/delivery.js';
import type {StartBillingSessionOptions} from '../checkout/handoff.js';
import {RecordStatus} from '../definitions.js';
import {normalizeToolResult, type McpToolResult, type ToolReturn} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {ChargeUsageInput} from '../mandates/receipts.js';
import {argsHash, okRefused, statusRefused} from './base.js';
import type {BillingRecordedResult, EmitChargeResult, EmitChargesItem} from './charges.js';
import type {CallerClient} from './clients.js';
import type {PricingUpdatedResult} from './pricing.js';
import {hasRequirePaymentOnlyFields} from './require-payment.js';
import {
  BillingSession,
  PaidCheckout,
  PaymentNotAdmitted,
  closeWithRetry,
  resolveBillingSessionHandle,
  type AddLineItemOptions,
  type BillingSessionCancelOptions,
  type BillingSessionCancelSubscriptionOptions,
  type BillingSessionCloseOptions,
  type BillingSessionPricingOptions,
  type BillingSessionReceiptInput,
  type BillingSessionReverseOptions,
  type BillingSessionSelector,
  type BillingSessionStatus,
  type BillingSessionTarget,
  type ChargeStepOptions,
  type ChargeStepResult,
  type ChargeStepSpec,
  type ResolveBillingSession,
} from './session-cart.js';
import type {
  CancelCheckoutResult,
  CloseCheckoutResult,
  ReverseCheckoutResult,
  UpdateReceiptResult,
} from './settlement.js';
import type {CancelSubscriptionResult} from './subscriptions.js';

/** The definition of a flexible tool (`lane.tool`): what `registerTools` reads plus an optional default `billingSession` selector. */
export type ToolDefinition<Args, Ctx> = {
  name: string;
  description?: string;
  /** The JSON Schema of the arguments, as the server lists it in `tools/list`. */
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Optional default billing session selector (`true`, static target, `BillingSession` handle, or per-call resolver). */
  billingSession?: BillingSessionSelector<Args, Ctx>;
};

/** Options for `ctx.startBillingSession` inside a `lane.tool` handler. */
export type ToolStartBillingSessionOptions<Args = unknown> = Omit<StartBillingSessionOptions<Args>, 'sessionId'> & {
  /** Optional explicit billing session id; defaults to the active session or a per-call session id when inline lines/budget are supplied. */
  sessionId?: string;
  /**
   * Whether `lane.tool` automatically bills any unbilled fixed lines and closes the checkout with delivery proof when
   * the handler succeeds (and cancels on handler failure or `isError`). Default: `false`.
   */
  autoClose?: boolean;
};

/** One line item staged onto a mutable `BillingSession` via `ctx.emitLineItem`, with optional `sessionId` override. */
export type ToolLineItemInput = AddLineItemOptions & {
  sessionId?: string;
};

/**
 * The options of `ctx.emitCharge` inside a `lane.tool` handler: optional `amountCents` (omitted for fixed, rated
 * variable with `usage`, and recurring subscription lines), targets an already-authorized checkout via explicit
 * `checkoutId`, explicit `sessionId`, or the active `ctx.session`. Requires `idempotencyKey` unless `startBillingSession`
 * opened a per-call session for this invocation.
 */
export type ToolChargeOptions = {
  amountCents?: number;
  checkoutId?: string;
  sessionId?: string;
  lineItemId?: string;
  usage?: ChargeUsageInput;
  discountCents?: number;
  idempotencyKey?: string;
  reason?: string;
  follows?: string;
};

/** Options for `ctx.updatePricing`: optional `checkoutId` defaults to the active `ctx.session` checkout, with shorthand `lineItemId` / `quoteCents` / `estimatedUnits`. */
export type ToolPricingOptions = BillingSessionPricingOptions & {
  checkoutId?: string;
};

/** Options for `ctx.close`: optional `checkoutId` defaults to the active `ctx.session` checkout, and `orderId` defaults to `ord_<checkoutId>`. */
export type ToolCloseOptions = BillingSessionCloseOptions & {
  checkoutId?: string;
};

/** Options for `ctx.cancel`: optional `checkoutId` defaults to the active `ctx.session` checkout. */
export type ToolCancelOptions = BillingSessionCancelOptions & {
  checkoutId?: string;
};

/** Options for `ctx.reverse`: optional `checkoutId` defaults to the active `ctx.session` checkout. */
export type ToolReverseOptions = BillingSessionReverseOptions & {
  checkoutId?: string;
};

/** Input for `ctx.updateReceipt`: optional `checkoutId` defaults to the active `ctx.session` checkout. */
export type ToolReceiptInput = BillingSessionReceiptInput & {
  checkoutId?: string;
};

/** Options for `ctx.cancelSubscription`: optional `checkoutId` defaults to the active `ctx.session` checkout, and optional `lineItemId` defaults to the single recurring line. */
export type ToolCancelSubscriptionOptions = BillingSessionCancelSubscriptionOptions & {
  checkoutId?: string;
};

/**
 * The unified billing session, authorization, metered charging, pricing, and settlement helpers passed to a
 * `lane.tool` handler. Unlike `lane.paidTool`, nothing opens or freezes a billing session until the handler explicitly
 * calls `ctx.startBillingSession(...)`.
 */
export type ToolCall = {
  /** The active `BillingSession` handle resolved for this tool call (or bound via `setBillingSession` / `startBillingSession`), else `null`. */
  readonly session: BillingSession | null;
  /** The active billing session id on `session`, else `null`. */
  readonly sessionId: string | null;
  /** The active checkout id on `session`, else `null`. */
  readonly checkoutId: string | null;
  /** The latest authorized `Checkout` snapshot on `session`, else `null`. */
  readonly checkout: Checkout | null;
  /** Answers a `BillingSession` for `target`, or the active `session` when omitted (throwing `TypeError` when unset). */
  billingSession(target?: BillingSessionTarget): BillingSession;
  /** Adopts a `BillingSession` handle or updates/creates the active session with `target`, returning the active handle. */
  setBillingSession(target: BillingSessionTarget): BillingSession;
  /** Swaps the active billing session handle's `sessionId` in place (or creates one if none was active), returning the active handle. */
  setSessionId(sessionId: string): BillingSession;
  /** Swaps the active billing session handle's `checkoutId` in place (or creates one if none was active), returning the active handle. */
  setCheckoutId(target: string | Checkout): BillingSession;
  /** Answers the combined status (`open`, `awaiting_approval`, `authorized`, `closed`, or `cancelled`), `BillingSessionSnapshot`, and `Checkout` (when frozen) of the active or named session. */
  sessionStatus(sessionId?: string): Promise<BillingSessionStatus>;
  /**
   * Starts or resumes a paid billing session for this tool call and returns the authorized `PaidCheckout`
   * (`BillingSession`). When buyer approval is required (`handoff`) or Lane refuses (`refused`), throws
   * `PaymentNotAdmitted`, which `lane.tool` catches and returns as the MCP tool result. Updates `ctx.session` with the
   * authorized checkout.
   */
  startBillingSession(options?: ToolStartBillingSessionOptions): Promise<PaidCheckout>;
  /** Emits one line item onto a mutable billing session without opening a checkout, tagging `tool` with this tool's name. */
  emitLineItem(input: ToolLineItemInput): Promise<BillingSessionSnapshot>;
  /**
   * Emits one billing event (charge or recurring subscription start) against an already-authorized checkout and
   * answers the recorded result. Never opens or freezes a billing session on its own: an unapproved session refuses
   * with `ap2_mandate_missing` via `PaymentNotAdmitted`.
   */
  emitCharge(options?: ToolChargeOptions): Promise<BillingRecordedResult>;
  /**
   * Runs one metered step paired with a deterministic idempotency key (`${checkoutId}:${stepId}` or
   * `${sessionId}:${stepId}`). Bills before running `work` by default, or after `work` when `when: 'after'` or `charge`
   * is a function of the work result. Throws `PaymentNotAdmitted` if the charge is not admitted.
   */
  chargeStep<T>(
    stepId: string,
    charge: ChargeStepSpec<T>,
    work: () => Promise<T> | T,
  ): Promise<ChargeStepResult<T>>;
  /** Bills every remaining unbilled fixed line item on the active checkout snapshot. */
  billFixedLines(): Promise<BillingRecordedResult[]>;
  /** Emits a batch of billing events against already-authorized checkouts. Never opens a checkout. */
  emitCharges(charges: readonly EmitChargesItem[]): Promise<EmitChargeResult[]>;
  /** Adjusts variable pricing or budget estimates on an authorized checkout; throws `PaymentNotAdmitted` if refused or reauthorization is required. */
  updatePricing(options?: ToolPricingOptions): Promise<PricingUpdatedResult>;
  /** Closes an authorized checkout with order confirmation and optional delivery proof. */
  close(options?: ToolCloseOptions): Promise<CloseCheckoutResult>;
  /** Cancels an open checkout and releases its hold. */
  cancel(options?: ToolCancelOptions): Promise<CancelCheckoutResult>;
  /** Reverses or refunds a closed checkout (full or partial). */
  reverse(options?: ToolReverseOptions): Promise<ReverseCheckoutResult>;
  /** Attests delivery with `proofHash` on a closed checkout. */
  updateReceipt(input: ToolReceiptInput): Promise<UpdateReceiptResult>;
  /** Stops the subscription of one recurring line item on a checkout. */
  cancelSubscription(options?: ToolCancelSubscriptionOptions): Promise<CancelSubscriptionResult>;
  /** Reads an existing checkout owned by the caller (defaulting to the active session checkout), or `null` when absent. */
  getCheckout(checkoutId?: string): Promise<Checkout | null>;
};

/**
 * The handler of a `lane.tool`: runs with full billing session control and may return an `McpToolResult`, a plain
 * string, or a plain JSON object/array (sync or async).
 */
export type ToolHandler<Args> = (args: Args, ctx: ToolCall) => Promise<ToolReturn> | ToolReturn;

function normalizeStepOptions(
  input: number | Omit<ChargeStepOptions, 'when'>,
): Omit<ChargeStepOptions, 'when'> {
  if (typeof input === 'number') return {amountCents: input};
  return input;
}

/**
 * Answers the MCP handler for a flexible tool (`lane.tool`). The handler runs immediately with a resolved
 * `BillingSession` (when available) and can stage line items (`emitLineItem`), inspect status (`sessionStatus`),
 * explicitly start or resume buyer authorization (`startBillingSession`), run metered steps (`chargeStep`), bill
 * charges/subscriptions (`emitCharge` / `emitCharges` / `billFixedLines`), adjust variable pricing (`updatePricing`),
 * or settle/cancel/reverse a checkout. Plain string and JSON returns are normalized into `McpToolResult`, and any
 * `PaymentNotAdmitted` is caught and returned as its MCP result.
 */
export function tool<Args, Ctx>(
  callerOf: (extra: Ctx) => CallerClient,
  definition: ToolDefinition<Args, Ctx>,
  handler: ToolHandler<Args>,
  defaultBillingSession?: ResolveBillingSession<Ctx>,
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  return async (args, extra) => {
    const client = callerOf(extra);
    let activeSession = await resolveBillingSessionHandle({
      toolSelector: definition.billingSession,
      configResolver: defaultBillingSession,
      args,
      extra,
      bind: (target) => client.billingSession(target),
    });
    let perCallSession = false;
    let shouldAutoClose = false;
    let settledManually = false;
    let chargeSeq = 0;
    const billedFixedLineKeys = new Set<string>();

    const resolveTargetSession = (explicit?: BillingSessionTarget): BillingSession => {
      if (explicit !== undefined) {
        if (explicit instanceof BillingSession) return explicit;
        if (typeof explicit === 'string') {
          const trimmed = explicit.trim();
          if (!trimmed) throw new TypeError(`tool "${definition.name}" requires a non-empty sessionId`);
          return activeSession && activeSession.sessionId === trimmed ? activeSession : client.billingSession(trimmed);
        }
        return client.billingSession(explicit);
      }
      if (activeSession) return activeSession;
      throw new TypeError(
        `tool "${definition.name}" requires a billingSession (pass sessionId, checkoutId, definition.billingSession, config.resolveBillingSession, args.session_id, args.checkout_id, or an MCP sessionId)`,
      );
    };

    const resolveCheckoutSession = (method: string, explicitCheckoutId?: string): BillingSession => {
      if (explicitCheckoutId !== undefined) {
        const trimmed = explicitCheckoutId.trim();
        if (!trimmed) throw new TypeError(`tool "${definition.name}" ${method} requires a non-empty checkoutId`);
        return activeSession && activeSession.checkoutId === trimmed ? activeSession : client.checkout(trimmed);
      }
      if (activeSession) return activeSession;
      throw new TypeError(
        `tool "${definition.name}" ${method} requires a checkoutId or active billingSession (pass checkoutId, definition.billingSession, config.resolveBillingSession, args.checkout_id, args.session_id, or call ctx.startBillingSession / ctx.setCheckoutId)`,
      );
    };

    const setSessionId = (sessionId: string): BillingSession => {
      if (activeSession) return activeSession.setSessionId(sessionId);
      activeSession = client.billingSession(sessionId);
      return activeSession;
    };

    const setCheckoutId = (target: string | Checkout): BillingSession => {
      if (activeSession) return activeSession.setCheckoutId(target);
      activeSession = client.checkout(target);
      return activeSession;
    };

    const setBillingSession = (target: BillingSessionTarget): BillingSession => {
      if (target instanceof BillingSession) {
        activeSession = target;
        return activeSession;
      }
      if (typeof target === 'string') return setSessionId(target);
      activeSession = client.billingSession(target);
      return activeSession;
    };

    const sessionStatus = (sessionId?: string): Promise<BillingSessionStatus> =>
      resolveTargetSession(sessionId).status();

    const startBillingSessionCall = async (
      options: ToolStartBillingSessionOptions = {},
    ): Promise<PaidCheckout> => {
      const {autoClose, sessionId: explicitSessionId, ...rest} = options;
      const hasInline =
        rest.price !== undefined ||
        (rest.lineItems !== undefined && rest.lineItems.length > 0) ||
        rest.budgetCents !== undefined;
      let targetSessionId: string;
      let isPerCall = false;
      if (explicitSessionId !== undefined) {
        const trimmed = typeof explicitSessionId === 'string' ? explicitSessionId.trim() : '';
        if (!trimmed) {
          throw new TypeError(`tool "${definition.name}" startBillingSession requires a non-empty sessionId`);
        }
        targetSessionId = trimmed;
      } else if (activeSession?.sessionId) {
        targetSessionId = activeSession.sessionId;
      } else if (hasInline) {
        targetSessionId = `${definition.name}:${argsHash(args)}`;
        isPerCall = true;
      } else {
        throw new TypeError(
          `tool "${definition.name}" startBillingSession requires a sessionId, a resolvable billingSession, or inline price/lineItems/budgetCents`,
        );
      }

      const synthesizeItem =
        rest.price !== undefined &&
        rest.lineItemId === undefined &&
        rest.item === undefined &&
        rest.lineItems === undefined;
      const requireOnly = hasRequirePaymentOnlyFields(rest);
      const bindTool = rest.tool !== undefined ? rest.tool : isPerCall || requireOnly ? definition.name : undefined;
      const bindArgs = rest.args !== undefined ? rest.args : isPerCall || requireOnly ? args : undefined;
      const reopen =
        rest.reopenClosedSession !== undefined
          ? rest.reopenClosedSession
          : isPerCall && !requireOnly
            ? true
            : undefined;

      const started = await client.startBillingSession({
        ...rest,
        ...(synthesizeItem ? {item: {id: `tool:${definition.name}`, title: definition.name}} : {}),
        sessionId: targetSessionId,
        ...(bindTool !== undefined ? {tool: bindTool} : {}),
        ...(bindArgs !== undefined ? {args: bindArgs} : {}),
        ...(reopen ? {reopenClosedSession: true} : {}),
      });
      if (!started.paid) throw new PaymentNotAdmitted(started);

      if (activeSession && (explicitSessionId === undefined || activeSession.sessionId === targetSessionId)) {
        activeSession.setCheckoutId(started.checkout);
      } else {
        activeSession = started;
      }
      perCallSession = isPerCall;
      if (autoClose === true) {
        shouldAutoClose = true;
        settledManually = false;
      }
      return started;
    };

    const emitLineItem = async (input: ToolLineItemInput): Promise<BillingSessionSnapshot> => {
      const {sessionId, ...line} = input;
      return resolveTargetSession(sessionId).add({...line, tool: line.tool ?? definition.name});
    };

    const emitChargeCall = async (options: ToolChargeOptions = {}): Promise<BillingRecordedResult> => {
      const named = typeof options.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
      if (!named && !perCallSession) {
        throw new TypeError(`tool "${definition.name}" emitCharge requires a non-empty options.idempotencyKey`);
      }
      if (options.checkoutId !== undefined && options.sessionId !== undefined) {
        throw new TypeError(`tool "${definition.name}" emitCharge accepts either checkoutId or sessionId, not both`);
      }
      let res: EmitChargeResult;
      let targetLineItemId = options.lineItemId;
      if (options.checkoutId !== undefined) {
        const target = resolveCheckoutSession('emitCharge', options.checkoutId);
        const key = named || `${target.checkoutId}:${++chargeSeq}`;
        res = await target.emitCharge({
          ...(targetLineItemId !== undefined ? {lineItemId: targetLineItemId} : {}),
          ...(options.amountCents !== undefined ? {amountCents: options.amountCents} : {}),
          ...(options.usage !== undefined ? {usage: options.usage} : {}),
          ...(options.discountCents !== undefined ? {discountCents: options.discountCents} : {}),
          idempotencyKey: key,
          ...(options.reason ? {reason: options.reason} : {}),
          ...(options.follows ? {follows: options.follows} : {}),
        });
      } else if (options.sessionId !== undefined) {
        const targetSessionId = resolveTargetSession(options.sessionId).sessionId!;
        const key = named || `${targetSessionId}:${++chargeSeq}`;
        const batch = await client.emitCharges([
          {
            sessionId: targetSessionId,
            ...(targetLineItemId !== undefined ? {lineItemId: targetLineItemId} : {}),
            ...(options.amountCents !== undefined ? {amountCents: options.amountCents} : {}),
            ...(options.usage !== undefined ? {usage: options.usage} : {}),
            ...(options.discountCents !== undefined ? {discountCents: options.discountCents} : {}),
            idempotencyKey: key,
            ...(options.reason ? {reason: options.reason} : {}),
            ...(options.follows ? {follows: options.follows} : {}),
          },
        ]);
        res = batch[0]!;
      } else if (activeSession?.checkoutId) {
        const currentLines = activeSession.snapshot?.cart.line_items ?? [];
        if (targetLineItemId === undefined && currentLines.length > 0) {
          targetLineItemId = currentLines.find((l) => l.price.type !== 'discount')?.id ?? currentLines[0]!.id;
        }
        const key = named || `${activeSession.checkoutId}:${++chargeSeq}`;
        res = await activeSession.emitCharge({
          ...(targetLineItemId !== undefined ? {lineItemId: targetLineItemId} : {}),
          ...(options.amountCents !== undefined ? {amountCents: options.amountCents} : {}),
          ...(options.usage !== undefined ? {usage: options.usage} : {}),
          ...(options.discountCents !== undefined ? {discountCents: options.discountCents} : {}),
          idempotencyKey: key,
          ...(options.reason ? {reason: options.reason} : {}),
          ...(options.follows ? {follows: options.follows} : {}),
        });
      } else {
        const targetSession = resolveTargetSession();
        const targetSessionId = targetSession.sessionId;
        if (!targetSessionId) {
          throw new TypeError(`tool "${definition.name}" emitCharge requires a checkoutId or sessionId`);
        }
        const key = named || `${targetSessionId}:${++chargeSeq}`;
        const batch = await client.emitCharges([
          {
            sessionId: targetSessionId,
            ...(targetLineItemId !== undefined ? {lineItemId: targetLineItemId} : {}),
            ...(options.amountCents !== undefined ? {amountCents: options.amountCents} : {}),
            ...(options.usage !== undefined ? {usage: options.usage} : {}),
            ...(options.discountCents !== undefined ? {discountCents: options.discountCents} : {}),
            idempotencyKey: key,
            ...(options.reason ? {reason: options.reason} : {}),
            ...(options.follows ? {follows: options.follows} : {}),
          },
        ]);
        res = batch[0]!;
      }
      if (res.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(res);
      const billedCheckoutId =
        res.kind === 'charge' ? res.receipt.checkout_id : (options.checkoutId ?? activeSession?.checkoutId);
      if (targetLineItemId !== undefined && billedCheckoutId) {
        billedFixedLineKeys.add(`${billedCheckoutId}:${targetLineItemId}`);
      }
      return res;
    };

    const chargeStepCall = async <T>(
      stepId: string,
      charge: ChargeStepSpec<T>,
      work: () => Promise<T> | T,
    ): Promise<ChargeStepResult<T>> => {
      const trimmedStep = typeof stepId === 'string' ? stepId.trim() : '';
      if (!trimmedStep) {
        throw new TypeError(`tool "${definition.name}" chargeStep requires a non-empty stepId`);
      }
      const target = resolveTargetSession();
      const prefix = target.checkoutId ?? target.sessionId;
      if (!prefix) {
        throw new TypeError(`tool "${definition.name}" chargeStep requires an active checkoutId or sessionId`);
      }
      const idempotencyKey = `${prefix}:${trimmedStep}`;
      const bill = async (raw: number | Omit<ChargeStepOptions, 'when'>): Promise<BillingRecordedResult> => {
        const opts = normalizeStepOptions(raw);
        return emitChargeCall({
          ...(opts.lineItemId !== undefined ? {lineItemId: opts.lineItemId} : {}),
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
    };

    const billFixedLinesCall = async (): Promise<BillingRecordedResult[]> => {
      const target = resolveCheckoutSession('billFixedLines');
      const snapshot = target.snapshot ?? (await target.get());
      if (!snapshot) {
        throw new PaymentNotAdmitted(
          statusRefused('ap2_mandate_missing', `billing session "${target.sessionId ?? ''}" has no checkout yet`),
        );
      }
      const currentId = target.checkoutId ?? snapshot.checkoutId;
      const recorded: BillingRecordedResult[] = [];
      for (const line of snapshot.cart.line_items) {
        const lineKey = `${currentId}:${line.id}`;
        if (line.price.type !== 'fixed' || billedFixedLineKeys.has(lineKey)) continue;
        const billed = await target.emitCharge({lineItemId: line.id, idempotencyKey: lineKey});
        if (billed.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(billed);
        billedFixedLineKeys.add(lineKey);
        recorded.push(billed);
      }
      return recorded;
    };

    const updatePricingCall = async (options: ToolPricingOptions = {}): Promise<PricingUpdatedResult> => {
      const {checkoutId, ...rest} = options;
      const target = resolveCheckoutSession('updatePricing', checkoutId);
      const res = await target.updatePricing(rest);
      if (res.status !== 'updated') throw new PaymentNotAdmitted(res);
      return res;
    };

    const closeCall = async (options: ToolCloseOptions = {}): Promise<CloseCheckoutResult> => {
      const {checkoutId, ...rest} = options;
      const target = resolveCheckoutSession('close', checkoutId);
      const res = await target.close(rest);
      if (res.ok && target === activeSession) settledManually = true;
      return res;
    };

    const cancelCall = async (options: ToolCancelOptions = {}): Promise<CancelCheckoutResult> => {
      const {checkoutId, ...rest} = options;
      const target = resolveCheckoutSession('cancel', checkoutId);
      const res = await target.cancel(rest);
      if (res.ok && target === activeSession) settledManually = true;
      return res;
    };

    const reverseCall = async (options: ToolReverseOptions = {}): Promise<ReverseCheckoutResult> => {
      const {checkoutId, ...rest} = options;
      return resolveCheckoutSession('reverse', checkoutId).reverse(rest);
    };

    const updateReceiptCall = async (input: ToolReceiptInput): Promise<UpdateReceiptResult> => {
      const {checkoutId, ...rest} = input;
      return resolveCheckoutSession('updateReceipt', checkoutId).updateReceipt(rest);
    };

    const cancelSubscriptionCall = async (
      options: ToolCancelSubscriptionOptions = {},
    ): Promise<CancelSubscriptionResult> => {
      const {checkoutId, ...rest} = options;
      return resolveCheckoutSession('cancelSubscription', checkoutId).cancelSubscription(rest);
    };

    const getCheckoutCall = async (checkoutId?: string): Promise<Checkout | null> => {
      const target = resolveCheckoutSession('getCheckout', checkoutId);
      return target.get();
    };

    const autoCancel = (failure?: unknown) => {
      if (!activeSession) return Promise.resolve();
      return activeSession.cancel().catch((cause: unknown) => {
        throw failure === undefined
          ? cause
          : new AggregateError([failure, cause], `the handler of "${definition.name}" failed, and the cancel of its checkout failed`);
      });
    };

    const toolCall: ToolCall = {
      get session() {
        return activeSession;
      },
      get sessionId() {
        return activeSession?.sessionId ?? null;
      },
      get checkoutId() {
        return activeSession?.checkoutId ?? null;
      },
      get checkout() {
        return activeSession?.snapshot ?? null;
      },
      billingSession: resolveTargetSession,
      setBillingSession,
      setSessionId,
      setCheckoutId,
      sessionStatus,
      startBillingSession: startBillingSessionCall,
      emitLineItem,
      emitCharge: emitChargeCall,
      chargeStep: chargeStepCall,
      billFixedLines: billFixedLinesCall,
      emitCharges: (charges) => client.emitCharges(charges),
      updatePricing: updatePricingCall,
      close: closeCall,
      cancel: cancelCall,
      reverse: reverseCall,
      updateReceipt: updateReceiptCall,
      cancelSubscription: cancelSubscriptionCall,
      getCheckout: getCheckoutCall,
    };

    let output: McpToolResult;
    try {
      output = normalizeToolResult(await handler(args, toolCall));
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      if (shouldAutoClose && !settledManually) await autoCancel(err);
      throw err;
    }
    if (!shouldAutoClose || settledManually || !activeSession) return output;
    if (output.isError) {
      await autoCancel();
      return output;
    }
    try {
      await billFixedLinesCall();
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      throw err;
    }
    const checkoutId = activeSession.checkoutId;
    if (!checkoutId) {
      return okRefused('ap2_mandate_missing', `billing session "${activeSession.sessionId ?? ''}" has no checkout yet`).response;
    }
    const closed = await closeWithRetry(activeSession, {
      orderId: `ord_${checkoutId}`,
      proofHash: computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue}),
      content: output.content,
      ...(output.structuredContent ? {structuredContent: output.structuredContent} : {}),
    });
    return closed.ok ? output : closed.response;
  };
}
