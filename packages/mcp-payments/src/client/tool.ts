/**
 * @file `tool`, the flexible MCP tool wrapper that `lane.tool` answers. The handler names its quote with
 * `ctx.quote(id)`, freezes it and opens or resumes payment authorization on it (`freeze`, `checkout`), runs metered loops with
 * deterministic idempotency keys (`chargeStep`), emits charges or recurring subscriptions (`emitCharge` /
 * `emitCharges`), adjusts variable pricing (`updatePricing`), and settles (`close`, `cancel`, `reverse`,
 * `updateReceipt`, `cancelSubscription`). Plain string and JSON returns are automatically wrapped into `McpToolResult`.
 */

import type {Checkout} from '../checkout/checkout.js';
import {computeProofHash} from '../checkout/delivery.js';
import {normalizeToolResult, type McpToolResult, type ToolReturn} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {ChargeUsageInput} from '../mandates/receipts.js';
import {okRefused, statusRefused} from './base.js';
import type {BillingRecordedResult, EmitChargeResult, EmitChargesItem} from './charges.js';
import type {CallerClient} from './clients.js';
import type {PricingUpdatedResult} from './pricing.js';
import {
  PaymentNotAdmitted,
  bindTool,
  closeWithRetry,
  recorded,
  type Quote,
  type QuoteCancelOptions,
  type QuoteCancelSubscriptionOptions,
  type QuoteCloseOptions,
  type QuotePricingOptions,
  type QuoteReceiptInput,
  type QuoteReverseOptions,
  type QuoteStatus,
  type QuoteTarget,
  type ChargeStepOptions,
  type ChargeStepResult,
  type ChargeStepSpec,
} from './quote.js';
import type {
  CancelCheckoutResult,
  CloseCheckoutResult,
  ReverseCheckoutResult,
  UpdateReceiptResult,
} from './settlement.js';
import type {CancelSubscriptionResult} from './subscriptions.js';

/** The definition of a flexible tool (`lane.tool`): the listed tool whose contract hash it binds. */
export type ToolDefinition = {
  name: string;
  description?: string;
  /** The JSON Schema of the arguments, as the server lists it in `tools/list`. */
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

/**
 * The options of `ctx.emitCharge` inside a `lane.tool` handler: optional `amountCents` (omitted for fixed, rated
 * variable with `usage`, and recurring subscription lines), targets an already-authorized checkout via explicit
 * `checkoutId`, explicit `quoteId`, or the handler's quote (`ctx.activeQuote`). Requires `idempotencyKey`.
 */
export type ToolChargeOptions = {
  amountCents?: number;
  checkoutId?: string;
  quoteId?: string;
  lineItemId?: string;
  usage?: ChargeUsageInput;
  discountCents?: number;
  idempotencyKey?: string;
  reason?: string;
  follows?: string;
};

/** Options for `ctx.updatePricing`: optional `checkoutId` defaults to the checkout of the handler's quote, with shorthand `lineItemId` / `expectedCents` / `estimatedUnits`. */
export type ToolPricingOptions = QuotePricingOptions & {
  checkoutId?: string;
};

/** Options for `ctx.close`: optional `checkoutId` defaults to the checkout of the handler's quote, and `orderId` defaults to `ord_<checkoutId>`. */
export type ToolCloseOptions = QuoteCloseOptions & {
  checkoutId?: string;
};

/** Options for `ctx.cancel`: optional `checkoutId` defaults to the checkout of the handler's quote. */
export type ToolCancelOptions = QuoteCancelOptions & {
  checkoutId?: string;
};

/** Options for `ctx.reverse`: optional `checkoutId` defaults to the checkout of the handler's quote. */
export type ToolReverseOptions = QuoteReverseOptions & {
  checkoutId?: string;
};

/** Input for `ctx.updateReceipt`: optional `checkoutId` defaults to the checkout of the handler's quote. */
export type ToolReceiptInput = QuoteReceiptInput & {
  checkoutId?: string;
};

/** Options for `ctx.cancelSubscription`: optional `checkoutId` defaults to the checkout of the handler's quote, and optional `lineItemId` defaults to the single recurring line. */
export type ToolCancelSubscriptionOptions = QuoteCancelSubscriptionOptions & {
  checkoutId?: string;
};

/**
 * The quote, authorization, metered charging, pricing, and settlement helpers passed to a `lane.tool` handler. The
 * SDK reads no quote id from the arguments or the MCP session: the handler names its quote with `ctx.quote(id)`.
 * Unlike `lane.paidTool`, nothing freezes or checks out a quote until the handler calls `ctx.quote(id).freeze(...)`
 * and `.checkout(...)`. A freeze whose `tool` is this tool binds its contract hash, and `checkout({autoClose: true})`
 * bills the unbilled fixed lines and closes the checkout when the handler succeeds.
 */
export type ToolCall = {
  /** The handler's quote: the quote that the handler named last with `ctx.quote(target)`, else `null`. */
  readonly activeQuote: Quote | null;
  /** The quote id of `activeQuote`, else `null`. */
  readonly quoteId: string | null;
  /** The checkout id that `activeQuote` recorded, else `null`. */
  readonly checkoutId: string | null;
  /** The latest `Checkout` snapshot of `activeQuote`, else `null`. */
  readonly checkout: Checkout | null;
  /**
   * Names the handler's quote and answers its `Quote` handle; a second call with the same quote id answers the same
   * handle. Without `target`, answers the handler's quote, and throws `TypeError` when the handler named none. The
   * handle's `freeze` binds this tool's contract hash when its `tool` is this tool, and its `checkout` takes
   * `autoClose`.
   */
  quote(target?: QuoteTarget): Quote;
  /** Answers the combined status (`open`, `awaiting_approval`, `authorized`, `closed`, or `cancelled`), `QuoteSnapshot`, and `Checkout` (when frozen) of the handler's or the named quote. */
  quoteStatus(quoteId?: string): Promise<QuoteStatus>;
  /**
   * Emits one billing event (charge or recurring subscription start) against an already-authorized checkout and
   * answers the recorded result. Never opens or freezes a quote on its own: an unapproved quote refuses
   * with `checkout_not_approved` via `PaymentNotAdmitted`.
   */
  emitCharge(options?: ToolChargeOptions): Promise<BillingRecordedResult>;
  /**
   * Runs one metered step paired with a deterministic idempotency key (`${checkoutId}:${stepId}` or
   * `${quoteId}:${stepId}`). Bills before running `work` by default, or after `work` when `when: 'after'` or `charge`
   * is a function of the work result. Throws `PaymentNotAdmitted` if the charge is not admitted.
   */
  chargeStep<T>(
    stepId: string,
    charge: ChargeStepSpec<T>,
    work: () => Promise<T> | T,
  ): Promise<ChargeStepResult<T>>;
  /** Bills every remaining unbilled fixed line item on the checkout of the handler's quote. */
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
  /** Reads an existing checkout owned by the caller (defaulting to the checkout of the handler's quote), or `null` when absent. */
  getCheckout(checkoutId?: string): Promise<Checkout | null>;
};

/**
 * The handler of a `lane.tool`: runs with full quote control and may return an `McpToolResult`, a plain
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
 * Answers the MCP handler for a flexible tool (`lane.tool`). The handler runs at once, names its quote with
 * `ctx.quote(id)`, and can inspect status (`quoteStatus`), freeze it and start or resume buyer authorization on it
 * (`ctx.quote(id).freeze`, `.checkout`), run metered steps (`chargeStep`), bill charges/subscriptions (`emitCharge` / `emitCharges` /
 * `billFixedLines`), adjust variable pricing (`updatePricing`), or settle/cancel/reverse a checkout. Plain string and
 * JSON returns are normalized into `McpToolResult`, and any `PaymentNotAdmitted` is caught and returned as its MCP
 * result.
 */
export function tool<Args, Ctx>(
  clientOf: (extra: Ctx) => CallerClient,
  definition: ToolDefinition,
  handler: ToolHandler<Args>,
  contractHash: string,
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  return async (args, extra) => {
    const client = clientOf(extra);
    let activeQuote: Quote | null = null;
    let shouldAutoClose = false;
    let settledManually = false;
    const billedFixedLineKeys = new Set<string>();
    const own = {
      name: definition.name,
      contractHash,
      autoClose: () => {
        shouldAutoClose = true;
        settledManually = false;
      },
    };
    const handleOf = (target: QuoteTarget): Quote => {
      const q = client.quote(target);
      bindTool(q, own);
      return q;
    };

    const nameQuote = (target?: QuoteTarget): Quote => {
      if (target === undefined) {
        if (activeQuote) return activeQuote;
        throw new TypeError(`tool "${definition.name}" names no quote: call ctx.quote(id) first`);
      }
      const id = typeof target === 'string' ? target.trim() : undefined;
      if (id !== undefined && activeQuote?.quoteId === id) return activeQuote;
      activeQuote = handleOf(target);
      return activeQuote;
    };

    const quoteOf = (quoteId?: string): Quote => {
      if (quoteId === undefined) return nameQuote();
      const trimmed = quoteId.trim();
      if (!trimmed) throw new TypeError(`tool "${definition.name}" requires a non-empty quoteId`);
      return activeQuote?.quoteId === trimmed ? activeQuote : handleOf(trimmed);
    };

    const checkoutQuote = (method: string, checkoutId?: string): Quote => {
      if (checkoutId === undefined) {
        if (activeQuote) return activeQuote;
        throw new TypeError(`tool "${definition.name}" ${method} requires a checkoutId, or a quote named with ctx.quote(id)`);
      }
      const trimmed = checkoutId.trim();
      if (!trimmed) throw new TypeError(`tool "${definition.name}" ${method} requires a non-empty checkoutId`);
      return activeQuote?.checkoutId === trimmed ? activeQuote : handleOf({checkoutId: trimmed});
    };

    const emitChargeCall = async (options: ToolChargeOptions = {}): Promise<BillingRecordedResult> => {
      const key = typeof options.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
      if (!key) {
        throw new TypeError(`tool "${definition.name}" emitCharge requires a non-empty options.idempotencyKey`);
      }
      if (options.checkoutId !== undefined && options.quoteId !== undefined) {
        throw new TypeError(`tool "${definition.name}" emitCharge accepts either checkoutId or quoteId, not both`);
      }
      const charge = {
        ...(options.amountCents !== undefined ? {amountCents: options.amountCents} : {}),
        ...(options.usage !== undefined ? {usage: options.usage} : {}),
        ...(options.discountCents !== undefined ? {discountCents: options.discountCents} : {}),
        idempotencyKey: key,
        ...(options.reason ? {reason: options.reason} : {}),
        ...(options.follows ? {follows: options.follows} : {}),
      };
      let lineItemId = options.lineItemId;
      let res: BillingRecordedResult;
      const target = options.checkoutId !== undefined ? checkoutQuote('emitCharge', options.checkoutId) : quoteOf(options.quoteId);
      if (target.checkoutId) {
        const lines = target.snapshot?.cart.line_items ?? [];
        if (lineItemId === undefined && options.checkoutId === undefined && lines.length > 0) {
          lineItemId = lines.find((l) => l.price.type !== 'discount')?.id ?? lines[0]!.id;
        }
        res = await target.emitCharge({...(lineItemId !== undefined ? {lineItemId} : {}), ...charge});
      } else {
        const quoteId = target.quoteId;
        if (!quoteId) throw new TypeError(`tool "${definition.name}" emitCharge requires a checkoutId or quoteId`);
        res = recorded((await client.emitCharges([{quoteId, ...(lineItemId !== undefined ? {lineItemId} : {}), ...charge}]))[0]!);
      }
      const billedCheckoutId = res.kind === 'charge' ? res.receipt.checkout_id : (options.checkoutId ?? target.checkoutId);
      if (lineItemId !== undefined && billedCheckoutId) billedFixedLineKeys.add(`${billedCheckoutId}:${lineItemId}`);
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
      const target = nameQuote();
      const prefix = target.checkoutId ?? target.quoteId;
      if (!prefix) {
        throw new TypeError(`tool "${definition.name}" chargeStep requires an active checkoutId or quoteId`);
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
      const target = checkoutQuote('billFixedLines');
      const snapshot = target.snapshot ?? (await target.get());
      if (!snapshot) {
        throw new PaymentNotAdmitted(statusRefused('checkout_not_approved', `quote "${target.quoteId ?? ''}" has no checkout yet`));
      }
      const currentId = target.checkoutId ?? snapshot.checkoutId;
      const recorded: BillingRecordedResult[] = [];
      for (const line of snapshot.cart.line_items) {
        const lineKey = `${currentId}:${line.id}`;
        if (line.price.type !== 'fixed' || billedFixedLineKeys.has(lineKey)) continue;
        const billed = await target.emitCharge({lineItemId: line.id, idempotencyKey: lineKey});
        billedFixedLineKeys.add(lineKey);
        recorded.push(billed);
      }
      return recorded;
    };

    const updatePricingCall = async (options: ToolPricingOptions = {}): Promise<PricingUpdatedResult> => {
      const {checkoutId, ...rest} = options;
      return checkoutQuote('updatePricing', checkoutId).updatePricing(rest);
    };

    const closeCall = async (options: ToolCloseOptions = {}): Promise<CloseCheckoutResult> => {
      const {checkoutId, ...rest} = options;
      const target = checkoutQuote('close', checkoutId);
      const res = await target.close(rest);
      if (res.ok && target === activeQuote) settledManually = true;
      return res;
    };

    const cancelCall = async (options: ToolCancelOptions = {}): Promise<CancelCheckoutResult> => {
      const {checkoutId, ...rest} = options;
      const target = checkoutQuote('cancel', checkoutId);
      const res = await target.cancel(rest);
      if (res.ok && target === activeQuote) settledManually = true;
      return res;
    };

    const autoCancel = (quote: Quote, failure?: unknown) =>
      quote.cancel().catch((cause: unknown) => {
        throw failure === undefined
          ? cause
          : new AggregateError([failure, cause], `the handler of "${definition.name}" failed, and the cancel of its checkout failed`);
      });

    const toolCall: ToolCall = {
      get activeQuote() {
        return activeQuote;
      },
      get quoteId() {
        return activeQuote?.quoteId ?? null;
      },
      get checkoutId() {
        return activeQuote?.checkoutId ?? null;
      },
      get checkout() {
        return activeQuote?.snapshot ?? null;
      },
      quote: nameQuote,
      quoteStatus: (quoteId) => quoteOf(quoteId).status(),
      emitCharge: emitChargeCall,
      chargeStep: chargeStepCall,
      billFixedLines: billFixedLinesCall,
      emitCharges: (charges) => client.emitCharges(charges),
      updatePricing: updatePricingCall,
      close: closeCall,
      cancel: cancelCall,
      reverse: ({checkoutId, ...rest} = {}) => checkoutQuote('reverse', checkoutId).reverse(rest),
      updateReceipt: ({checkoutId, ...rest}) => checkoutQuote('updateReceipt', checkoutId).updateReceipt(rest),
      cancelSubscription: ({checkoutId, ...rest} = {}) => checkoutQuote('cancelSubscription', checkoutId).cancelSubscription(rest),
      getCheckout: (checkoutId) => checkoutQuote('getCheckout', checkoutId).get(),
    };

    let output: McpToolResult;
    try {
      output = normalizeToolResult(await handler(args, toolCall));
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      if (shouldAutoClose && !settledManually && activeQuote) await autoCancel(activeQuote, err);
      throw err;
    }
    const quote = activeQuote as Quote | null;
    if (!shouldAutoClose || settledManually || !quote) return output;
    if (output.isError) {
      await autoCancel(quote);
      return output;
    }
    try {
      await billFixedLinesCall();
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      throw err;
    }
    const checkoutId = quote.checkoutId;
    if (!checkoutId) {
      return okRefused('checkout_not_approved', `quote "${quote.quoteId ?? ''}" has no checkout yet`).response;
    }
    const closed = await closeWithRetry(quote, {
      orderId: `ord_${checkoutId}`,
      proofHash: computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue}),
      content: output.content,
      ...(output.structuredContent ? {structuredContent: output.structuredContent} : {}),
    });
    return closed.ok ? output : closed.response;
  };
}
