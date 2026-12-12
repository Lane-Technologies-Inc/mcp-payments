/**
 * @file `paidTool`, the tool wrapper that `lane.paidTool` answers, and `PaymentNotAdmitted`, the signal that its
 * `charge` and `updatePricing` helpers throw. Part of the `client` area. It imports no MCP server library: the handler
 * it answers takes the arguments and the request context and answers an MCP tool result.
 */

import type {VariablePriceAdjustment} from '../catalog/cart.js';
import type {LineItemPrice} from '../catalog/prices.js';
import type {DiscountProduct, LineItemInput, Product, ProductInput} from '../catalog/products.js';
import type {Checkout} from '../checkout/checkout.js';
import {computeProofHash} from '../checkout/delivery.js';
import type {CallerIdentity} from '../checkout/identities.js';
import type {SavedCard} from '../checkout/payment-methods.js';
import {RecordStatus} from '../definitions.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import {retryableStatus, type McpToolResult} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {BuyerField, PaymentMethodRail} from '../lib/proto.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {ChargeUsageInput, PaymentReceiptMandate} from '../mandates/receipts.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {argsHash} from './base.js';
import type {EmitChargeResult} from './charges.js';
import type {CallerClient} from './clients.js';
import type {ResolveCart} from './merchant.js';
import type {
  CheckoutPricingUpdatedResult,
  UpdateCheckoutPricingOptions,
  UpdateCheckoutPricingResult,
} from './pricing.js';
import {resolveSharedCartId, type CartSelector} from './session-cart.js';
import type {
  CancelCheckoutResult,
  CloseCheckoutOptions,
  CloseCheckoutResult,
} from './settlement.js';

/** A recorded charge: the charge receipt and the admission state of the window. */
export type ChargeRecorded = Extract<EmitChargeResult, {status: typeof RecordStatus.Recorded}>;

/** A charge that the window did not admit: a reauthorization, a handoff or a refusal, each with its MCP result. */
export type ChargeNotAdmitted = Exclude<EmitChargeResult, {status: typeof RecordStatus.Recorded}>;

/** A pricing update that did not succeed immediately: a reauthorization challenge or a refusal, each with its MCP result. */
export type PricingUpdateNotAdmitted = Exclude<UpdateCheckoutPricingResult, {status: 'updated'}>;

/** A charge or pricing update outcome that was not admitted, carrying the MCP result to return to the agent. */
export type PaymentFailure = ChargeNotAdmitted | PricingUpdateNotAdmitted;

/**
 * The signal that `charge` or `updatePricing` of a wrapped handler throws when the window does not admit the operation:
 * buyer reauthorization is needed (`reauthorization_required`), payment approval is required (`payment_required`), or
 * Lane refused it (`refused`). `status` names which, `result` is the MCP result to answer, and `outcome` (aliased as
 * `charge`) is the full result object. The wrapper catches exactly this type and answers `result`. A handler may catch
 * it to clean up or to answer a partial result, and may throw it again.
 */
export class PaymentNotAdmitted extends Error {
  readonly status: PaymentFailure['status'];
  readonly result: McpToolResult;
  readonly outcome: PaymentFailure;
  readonly charge: PaymentFailure;

  constructor(outcome: PaymentFailure) {
    super(`payment was not admitted: ${outcome.status}`);
    this.name = 'PaymentNotAdmitted';
    this.status = outcome.status;
    this.result = outcome.response;
    this.outcome = outcome;
    this.charge = outcome;
  }
}

/** A value of a definition, or a function of the tool arguments that answers it. */
type OfArgs<Args, T> = T | ((args: Args) => T);

/**
 * The definition of a paid tool: what `registerTools` reads (`name`, `description`, `inputSchema`, `annotations`),
 * what authorization envelope the tool opens (`budgetCents`, optional `predictedBudgetCents`, `lineItems`, `price`
 * with optional `item`, or a pre-populated `cart`), optional `checkoutDescription`, the buyer fields it needs, and its
 * checkout lifecycle (`cart` and `autoClose`). Products and carts are optional: a paid tool can specify only
 * `budgetCents` (for example, auctions, bids, deposits, or open-ended agent tasks) and still capture the user's open
 * payment mandate and processor-wallet credential exchange before running.
 */
export type PaidToolDefinition<Args, Ctx> = {
  name: string;
  description?: string;
  /** The JSON Schema of the arguments, as the server lists it in `tools/list`. */
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Optional single-line price shorthand (value or function of tool arguments). */
  price?: OfArgs<Args, LineItemPrice>;
  /** Optional catalog product id or inline item for `price` shorthand; synthesized from `name` when omitted. */
  item?: OfArgs<Args, string | Product | ProductInput | DiscountProduct>;
  /** Optional line items for this checkout (value or function of tool arguments). */
  lineItems?: OfArgs<Args, readonly LineItemInput[]>;
  /**
   * Explicit budget ceiling in integer cents (value or function of tool arguments). Use alone for budget-only
   * checkouts without products or line items, or alongside `lineItems`/`price` to set a higher ceiling.
   */
  budgetCents?: OfArgs<Args, number>;
  /**
   * Optional initial predicted total in integer cents for budget-only checkouts (`0 <= predictedBudgetCents <= budgetCents`).
   * Checkouts with line items derive `predicted_budget_cents` automatically from their line items.
   */
  predictedBudgetCents?: OfArgs<Args, number>;
  /** Optional buyer-facing checkout summary (value or function of tool arguments). */
  checkoutDescription?: OfArgs<Args, string>;
  /** Optional payment method rails advertised in the approval handoff. */
  paymentMethods?: readonly PaymentMethodRail[];
  requiredBuyerFields?: readonly BuyerField[];
  /**
   * Whether the wrapper automatically closes a per-call checkout when the handler succeeds. Defaults to `true` when
   * `cart` is absent and `false` when `cart` is supplied. Set `false` for checkouts that outlive a single tool call
   * (for example, auctions, bids, deposits, or multi-step escrow).
   */
  autoClose?: boolean;
  /**
   * Shared session cart or checkout envelope that this call bills (`true` to resolve via `config.resolveCart`,
   * `args.cart_id`/`args.cartId`, or MCP `sessionId`, or a custom resolver); absent for one checkout per call when
   * `price`, `lineItems`, or `budgetCents` is supplied.
   */
  cart?: CartSelector<Args, Ctx>;
};

/**
 * The options of `charge`: optional `lineItemId` (omitted on budget-only checkouts or defaulted to the first billable
 * line item), optional `usage` and `discountCents`, the idempotency key, and the reason. A tool on a session cart must
 * pass `idempotencyKey`; a per-call tool may omit it and the wrapper numbers its charges.
 */
export type PaidToolChargeOptions = {
  lineItemId?: string;
  usage?: ChargeUsageInput;
  discountCents?: number;
  idempotencyKey?: string;
  reason?: string;
};

/**
 * Options for `paid.updatePricing`: submit or adjust variable line item prices (via `lineItems`, or shorthand
 * `quoteCents` / `estimatedUnits` with optional `lineItemId`), or update a budget-only checkout's `predictedBudgetCents`
 * or `budgetCents`, without emitting a billing event.
 */
export type PaidToolPricingOptions = Omit<UpdateCheckoutPricingOptions, 'checkoutId'> & {
  /** Shorthand variable line item id when passing `quoteCents` or `estimatedUnits` directly; defaults to the single variable line item. */
  lineItemId?: string;
  /** Shorthand updated price estimate in integer cents for one variable line item. */
  quoteCents?: number;
  /** Shorthand updated estimated unit quantity for one rated variable line item. */
  estimatedUnits?: string;
};

/** Options for `paid.close`: closes the authorized checkout with an optional custom `orderId` (defaults to `ord_<checkoutId>`). */
export type PaidToolCloseOptions = Omit<CloseCheckoutOptions, 'checkoutId' | 'orderId'> & {
  orderId?: string;
};

/** What a wrapped handler receives beside the arguments: the caller, verified mandate and receipt, checkout, buyer, and billing/pricing helpers. */
export type PaidToolCall = {
  readonly caller: CallerIdentity;
  readonly checkout: Checkout;
  /** The verified buyer-signed open payment mandate captured by the processor-wallet handshake. */
  readonly mandate: OpenPaymentMandate;
  /** The verified processor-signed payment receipt proving credential exchange and authorization. */
  readonly paymentReceipt: PaymentReceiptMandate;
  /** Saved card summary when paid over a vaulted card, else `undefined`. */
  readonly paymentMethod?: SavedCard;
  /** The disclosed buyer fields on the call that authorized the checkout, else `null`. */
  readonly buyer: BuyerInfo | null;
  /**
   * Records a billing event against the checkout and answers the recorded charge. When the window does not admit it,
   * throws `PaymentNotAdmitted`. Pass `undefined` for `amountCents` only when charging a rated variable line item with
   * `options.usage`. A tool that auto-bills fixed prices per call takes no manual charge and throws `TypeError`.
   */
  charge(amountCents: number | undefined, options?: PaidToolChargeOptions): Promise<ChargeRecorded>;
  billFixedLines(): Promise<ChargeRecorded[]>;
  /**
   * Submits or adjusts variable line item prices (or a budget-only checkout's predicted total or budget ceiling)
   * without emitting a billing event. The processor refreshes its internal authorization transparently when the live
   * mandate covers the update, or throws `PaymentNotAdmitted` carrying the wallet/card reauthorization handoff when
   * buyer approval is required.
   */
  updatePricing(options?: PaidToolPricingOptions): Promise<CheckoutPricingUpdatedResult>;
  close(options?: PaidToolCloseOptions): Promise<CloseCheckoutResult>;
  cancel(reason?: string): Promise<CancelCheckoutResult>;
};

/** The handler of a paid tool: it runs only on an authorized checkout with a verified mandate and payment receipt. */
export type PaidToolHandler<Args> = (args: Args, paid: PaidToolCall) => Promise<McpToolResult>;

const valueOf = <Args, T>(v: OfArgs<Args, T> | undefined, args: Args): T | undefined =>
  typeof v === 'function' ? (v as (a: Args) => T)(args) : v;

function resolveOpenInput<Args, Ctx>(
  definition: PaidToolDefinition<Args, Ctx>,
  args: Args,
): {
  lineItems: readonly LineItemInput[];
  budgetCents?: number;
  predictedBudgetCents?: number;
  description?: string;
} {
  const budgetCents = valueOf(definition.budgetCents, args);
  const predictedBudgetCents = valueOf(definition.predictedBudgetCents, args);
  const description = valueOf(definition.checkoutDescription, args);
  const explicitLines = valueOf(definition.lineItems, args);
  let lineItems: readonly LineItemInput[] = [];
  if (explicitLines !== undefined) {
    lineItems = explicitLines;
  } else {
    const price = valueOf(definition.price, args);
    if (price !== undefined) {
      const item = valueOf(definition.item, args);
      lineItems =
        item !== undefined
          ? [{item, price}]
          : [{id: `tool:${definition.name}`, title: definition.name, price}];
    }
  }
  return {
    lineItems,
    ...(budgetCents !== undefined ? {budgetCents} : {}),
    ...(predictedBudgetCents !== undefined ? {predictedBudgetCents} : {}),
    ...(description !== undefined ? {description} : {}),
  };
}

const CLOSE_RETRY_DELAYS_MS = [200, 500] as const;

async function closeWithRetry(client: CallerClient, options: CloseCheckoutOptions): Promise<CloseCheckoutResult> {
  let attempt = 0;
  for (;;) {
    try {
      const closed = await client.closeCheckout(options);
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
 * Answers the handler that a paid tool passes to its MCP server library. Before the handler runs, it forces the
 * checkout authorization and processor-wallet handshake via `openCheckout` using the tool's budget, line items, or
 * session cart: without an approval it answers the handoff, and for a refusal (also of an unauthenticated caller) it
 * answers the refusal without running the handler. On an authorized checkout it exposes the verified `mandate`,
 * `paymentReceipt`, `checkout`, `buyer`, `charge`, `billFixedLines`, `updatePricing`, `close`, and `cancel` helpers to
 * the handler.
 *
 * When `autoClose` is enabled (the default for per-call tools without a shared cart), fixed lines bill after the
 * handler and the wrapper closes the checkout with the handler's output as proof; other auto-closing tools close after
 * the handler's charges. A handler that throws `PaymentNotAdmitted` (from `charge`, `billFixedLines`, or
 * `updatePricing`) returns its MCP handoff/refusal result and leaves the checkout open for retry. Any other throw or
 * `isError` result cancels an auto-closing checkout. When `autoClose` is `false` (or a shared cart is used), the
 * wrapper leaves the checkout open after the handler returns unless the handler calls `paid.close()` or `paid.cancel()`.
 */
export function paidTool<Args, Ctx>(
  callerOf: (extra: Ctx) => CallerClient,
  definition: PaidToolDefinition<Args, Ctx>,
  handler: PaidToolHandler<Args>,
  defaultCart?: ResolveCart<Ctx>,
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  return async (args, extra) => {
    const client = callerOf(extra);
    const openInput = resolveOpenInput(definition, args);
    const usesSharedCart =
      definition.cart !== undefined || (openInput.lineItems.length === 0 && openInput.budgetCents === undefined);
    let cartId: string;
    if (usesSharedCart) {
      const shared = await resolveSharedCartId({
        toolSelector: definition.cart,
        configResolver: defaultCart,
        args,
        extra,
      });
      if (!shared) {
        throw new TypeError(
          `paid tool "${definition.name}" needs budgetCents, lineItems, price, or a resolvable cart (pass definition.cart, config.resolveCart, args.cart_id, or an MCP sessionId)`,
        );
      }
      cartId = shared;
    } else {
      cartId = `${definition.name}:${argsHash(args)}`;
    }
    const perCall = !usesSharedCart;
    const shouldClose = definition.autoClose ?? perCall;
    const opened = await client.openCheckout({
      cartId,
      ...(openInput.lineItems.length > 0 ? {lineItems: openInput.lineItems} : {}),
      ...(openInput.budgetCents !== undefined ? {budgetCents: openInput.budgetCents} : {}),
      ...(openInput.predictedBudgetCents !== undefined ? {predictedBudgetCents: openInput.predictedBudgetCents} : {}),
      ...(openInput.description !== undefined ? {description: openInput.description} : {}),
      ...(definition.paymentMethods?.length ? {paymentMethods: definition.paymentMethods} : {}),
      ...(definition.requiredBuyerFields?.length ? {requiredBuyerFields: definition.requiredBuyerFields} : {}),
      ...(perCall ? {tool: definition.name, args, reopenClosedCart: true} : {}),
    });
    if (!opened.paid) return opened.response;
    const {checkoutId} = opened.checkout;
    const lines = opened.checkout.cart.line_items;
    const fixed =
      shouldClose &&
      lines.some((l) => l.price.type === 'fixed') &&
      lines.every((l) => l.price.type === 'fixed' || l.price.type === 'discount');
    const billedFixedLineIds = new Set<string>();
    let settledManually = false;
    let n = 0;
    const charge = async (amountCents: number | undefined, options: PaidToolChargeOptions = {}): Promise<ChargeRecorded> => {
      if (fixed) throw new TypeError(`paid tool "${definition.name}" sells fixed prices per call; the wrapper bills them after the handler`);
      n++;
      const named = options.idempotencyKey?.trim();
      if (!perCall && !named) {
        throw new TypeError(`paid tool "${definition.name}" bills a session cart: charge needs options.idempotencyKey, which names the unit of work`);
      }
      const key = named || `${checkoutId}:${n}`;
      const defaultLineItemId = lines.length > 0 ? (lines.find((l) => l.price.type !== 'discount')?.id ?? lines[0]!.id) : undefined;
      const lineItemId = options.lineItemId ?? defaultLineItemId;
      const res = await client.emitCharge({
        checkoutId,
        ...(lineItemId !== undefined ? {lineItemId} : {}),
        ...(amountCents !== undefined ? {amountCents} : {}),
        ...(options.usage !== undefined ? {usage: options.usage} : {}),
        ...(options.discountCents !== undefined ? {discountCents: options.discountCents} : {}),
        idempotencyKey: key,
        ...(options.reason ? {reason: options.reason} : {}),
      });
      if (res.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(res);
      if (lineItemId !== undefined) billedFixedLineIds.add(lineItemId);
      return res;
    };
    const billFixedLines = async (): Promise<ChargeRecorded[]> => {
      const recorded: ChargeRecorded[] = [];
      for (const line of lines) {
        if (line.price.type !== 'fixed' || billedFixedLineIds.has(line.id)) continue;
        const billed = await client.emitCharge({checkoutId, lineItemId: line.id, idempotencyKey: `${checkoutId}:${line.id}`});
        if (billed.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(billed);
        billedFixedLineIds.add(line.id);
        recorded.push(billed);
      }
      return recorded;
    };
    const updatePricing = async (
      options: PaidToolPricingOptions = {},
    ): Promise<CheckoutPricingUpdatedResult> => {
      const {lineItemId, quoteCents, estimatedUnits, lineItems: explicitAdjustments, ...rest} = options;
      let lineItems: readonly VariablePriceAdjustment[] | undefined = explicitAdjustments;
      if (quoteCents !== undefined || estimatedUnits !== undefined || lineItemId !== undefined) {
        if (explicitAdjustments !== undefined) {
          throw new TypeError(`paid tool "${definition.name}" updatePricing takes either lineItems or shorthand quoteCents/estimatedUnits, not both`);
        }
        const variableLines = lines.filter((l) => l.price.type === 'variable');
        let targetId = lineItemId;
        if (targetId === undefined) {
          if (variableLines.length === 1) {
            targetId = variableLines[0]!.id;
          } else if (variableLines.length === 0) {
            throw new TypeError(`paid tool "${definition.name}" has no variable line items; pass predictedBudgetCents for budget-only checkouts`);
          } else {
            throw new TypeError(`paid tool "${definition.name}" has multiple variable line items; pass lineItemId or lineItems`);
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
      const res = await client.updateCheckoutPricing({
        ...rest,
        ...(lineItems !== undefined ? {lineItems} : {}),
        checkoutId,
      });
      if (res.status !== 'updated') throw new PaymentNotAdmitted(res);
      return res;
    };
    const close = async (options: PaidToolCloseOptions = {}): Promise<CloseCheckoutResult> => {
      const {orderId, ...rest} = options;
      const res = await client.closeCheckout({...rest, checkoutId, orderId: orderId ?? `ord_${checkoutId}`});
      if (res.ok) settledManually = true;
      return res;
    };
    const cancelCheckoutCall = async (reason?: string): Promise<CancelCheckoutResult> => {
      const res = await client.cancelCheckout({checkoutId, ...(reason !== undefined ? {reason} : {})});
      if (res.ok) settledManually = true;
      return res;
    };
    const cancel = (failure?: unknown) =>
      client.cancelCheckout({checkoutId}).catch((cause: unknown) => {
        throw failure === undefined ? cause : new AggregateError([failure, cause], `the handler of "${definition.name}" failed, and the cancel of its checkout failed`);
      });
    let output: McpToolResult;
    try {
      output = await handler(args, {
        caller: opened.caller,
        checkout: opened.checkout,
        mandate: opened.mandate,
        paymentReceipt: opened.paymentReceipt,
        ...(opened.paymentMethod ? {paymentMethod: opened.paymentMethod} : {}),
        buyer: opened.buyer,
        charge,
        billFixedLines,
        updatePricing,
        close,
        cancel: cancelCheckoutCall,
      });
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      if (shouldClose && !settledManually) await cancel(err);
      throw err;
    }
    if (!shouldClose || settledManually) return output;
    if (output.isError) {
      await cancel();
      return output;
    }
    for (const line of lines) {
      if (line.price.type !== 'fixed' || billedFixedLineIds.has(line.id)) continue;
      const billed = await client.emitCharge({checkoutId, lineItemId: line.id, idempotencyKey: `${checkoutId}:${line.id}`});
      if (billed.status !== RecordStatus.Recorded) return billed.response;
      billedFixedLineIds.add(line.id);
    }
    const closed = await closeWithRetry(client, {
      checkoutId,
      orderId: `ord_${checkoutId}`,
      proofHash: computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue}),
      content: output.content,
      ...(output.structuredContent ? {structuredContent: output.structuredContent} : {}),
    });
    return closed.ok ? output : closed.response;
  };
}
