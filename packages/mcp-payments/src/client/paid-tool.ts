/**
 * @file `paidTool`, the simple fixed-price paid tool wrapper that `lane.paidTool` answers. Authorizes a fixed price
 * before running the handler, wraps plain string/JSON returns into `McpToolResult`, bills the fixed line on success,
 * closes with delivery proof, and cancels on handler failure. For variable pricing, recurring subscriptions,
 * budget-only envelopes, or multi-tool billing sessions, use `lane.tool` with `ctx.startBillingSession`.
 */

import {FixedPrice} from '../line-items/prices.js';
import {
  isDiscountLineItem,
  type LineItemDefinition,
  type LineItemDefinitionInput,
  type LineItemInput,
} from '../line-items/line-items.js';
import type {Checkout} from '../checkout/checkout.js';
import {computeProofHash} from '../checkout/delivery.js';
import type {CallerIdentity} from '../checkout/identities.js';
import type {SavedCard} from '../checkout/payment-methods.js';
import {RecordStatus} from '../definitions.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import {normalizeToolResult, type McpToolResult, type ToolReturn} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {BuyerField, PaymentMethodRail} from '../lib/proto.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {PaymentReceiptMandate} from '../mandates/receipts.js';
import {argsHash} from './base.js';
import type {CallerClient} from './clients.js';
import {
  BillingSession,
  PaymentNotAdmitted,
  closeWithRetry,
  resolveBillingSessionHandle,
  type BillingSessionCancelOptions,
  type BillingSessionSelector,
  type BillingSessionTarget,
  type ResolveBillingSession,
} from './session-cart.js';
import type {CancelCheckoutResult} from './settlement.js';

/** A value of a definition, or a function of the tool arguments that answers it. */
type OfArgs<Args, T> = T | ((args: Args) => T);

/**
 * The definition of a fixed-price paid tool (`lane.paidTool`): what `registerTools` reads (`name`, `description`,
 * `inputSchema`, `annotations`), the fixed `price` (non-negative integer cents or `FixedPrice`), optional catalog or
 * inline `item`, optional `checkoutDescription`, payment method rails, buyer fields, and an optional client-supplied
 * `billingSession` handle/selector.
 */
export type PaidToolDefinition<Args, Ctx> = {
  name: string;
  description?: string;
  /** The JSON Schema of the arguments, as the server lists it in `tools/list`. */
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Fixed price in non-negative integer cents or a `FixedPrice` instance (value or function of tool arguments). */
  price: OfArgs<Args, number | FixedPrice>;
  /** Optional catalog line item id or inline line item definition; synthesized from `name` when omitted. */
  item?: OfArgs<Args, string | LineItemDefinition | LineItemDefinitionInput>;
  /** Optional buyer-facing checkout summary (value or function of tool arguments). */
  checkoutDescription?: OfArgs<Args, string>;
  /** Optional payment method rails advertised in the approval handoff. */
  paymentMethods?: readonly PaymentMethodRail[];
  requiredBuyerFields?: readonly BuyerField[];
  /**
   * Optional client-supplied `BillingSession` handle or selector. When this resolves to a `BillingSession` handle,
   * the wrapper binds the opened checkout onto that handle and exposes it as `paid.session`, so swapping its
   * `checkoutId` via `setCheckoutId` from either client code or the handler redirects auto-billing and auto-closing.
   */
  billingSession?: BillingSessionSelector<Args, Ctx>;
};

/** What a `lane.paidTool` handler receives beside the arguments: the caller, live `BillingSession`, verified mandate and receipt, buyer, and swap/cancel helpers. */
export type PaidToolCall = {
  readonly caller: CallerIdentity;
  /** Live `BillingSession` handle for this tool call; swap its target in place with `setSessionId` or `setCheckoutId`. */
  readonly session: BillingSession;
  /** The active billing session identifier on `session`. */
  readonly sessionId: string;
  /** The active checkout identifier on `session`. */
  readonly checkoutId: string;
  /** The authorized `Checkout` snapshot, updated after `get`, `cancel`, or `setCheckoutId`. */
  readonly checkout: Checkout;
  /** The verified buyer-signed open payment mandate captured by the processor-wallet handshake. */
  readonly mandate: OpenPaymentMandate;
  /** The verified processor-signed payment receipt proving credential exchange and authorization. */
  readonly paymentReceipt: PaymentReceiptMandate;
  /** Saved card summary when paid over a vaulted card, else `undefined`. */
  readonly paymentMethod?: SavedCard;
  /** The disclosed buyer fields on the call that authorized the checkout, else `null`. */
  readonly buyer: BuyerInfo | null;
  /** Swaps the active `BillingSession` handle's `sessionId` in place and returns the handle. */
  setSessionId(sessionId: string): BillingSession;
  /** Swaps the active `BillingSession` handle's `checkoutId` in place and returns the handle. */
  setCheckoutId(target: string | Checkout): BillingSession;
  /** Adopts a `BillingSession` handle or updates the active handle with `target`, returning the active handle. */
  setBillingSession(target: BillingSessionTarget): BillingSession;
  /** Reads the active checkout from the processor and updates the handle's cached snapshot. */
  get(): Promise<Checkout | null>;
  /** Cancels the active checkout and releases its hold, skipping automatic billing and closing. */
  cancel(options?: BillingSessionCancelOptions): Promise<CancelCheckoutResult>;
};

/**
 * The handler of a fixed-price paid tool: runs only after authorization and may return an `McpToolResult`, a plain
 * string, or a plain JSON object/array (sync or async).
 */
export type PaidToolHandler<Args> = (args: Args, paid: PaidToolCall) => Promise<ToolReturn> | ToolReturn;

const valueOf = <Args, T>(v: OfArgs<Args, T> | undefined, args: Args): T | undefined =>
  typeof v === 'function' ? (v as (a: Args) => T)(args) : v;

function resolveFixedPrice<Args, Ctx>(definition: PaidToolDefinition<Args, Ctx>, args: Args): FixedPrice {
  const raw = valueOf(definition.price, args);
  if (typeof raw === 'number') {
    return new FixedPrice({amount_cents: raw});
  }
  if (raw instanceof FixedPrice) {
    return raw;
  }
  throw new TypeError(
    `paid tool "${definition.name}" only supports fixed prices (integer cents or FixedPrice); use lane.tool with ctx.startBillingSession for variable, recurring, budget-only, or multi-tool billing sessions`,
  );
}

function resolveFixedLineItems<Args, Ctx>(
  definition: PaidToolDefinition<Args, Ctx>,
  args: Args,
): readonly LineItemInput[] {
  const fixedPrice = resolveFixedPrice(definition, args);
  const item = valueOf(definition.item, args);
  if (item !== undefined && typeof item !== 'string' && isDiscountLineItem(item)) {
    throw new TypeError(
      `paid tool "${definition.name}" does not accept a DiscountLineItem directly; use lane.tool with ctx.startBillingSession for multi-line or discounted billing sessions`,
    );
  }
  return item !== undefined
    ? [{item, price: fixedPrice}]
    : [{id: `tool:${definition.name}`, title: definition.name, price: fixedPrice}];
}

/**
 * Answers the MCP handler for a fixed-price paid tool. Before running `handler`, it authorizes the fixed price via
 * `startBillingSession` (reopening closed sessions automatically): without buyer approval it answers the handoff, and
 * for a refusal it answers the refusal without running `handler`. When `handler` succeeds, the wrapper normalizes its
 * return value to an `McpToolResult`, bills the fixed line on the active `BillingSession` handle, and closes the
 * checkout with delivery proof. On a handler error or `isError` result, the wrapper cancels the checkout.
 */
export function paidTool<Args, Ctx>(
  callerOf: (extra: Ctx) => CallerClient,
  definition: PaidToolDefinition<Args, Ctx>,
  handler: PaidToolHandler<Args>,
  defaultBillingSession?: ResolveBillingSession<Ctx>,
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  return async (args, extra) => {
    const client = callerOf(extra);
    const lineItems = resolveFixedLineItems(definition, args);
    const description = valueOf(definition.checkoutDescription, args);
    const defaultSessionId = `${definition.name}:${argsHash(args)}`;
    const supplied =
      definition.billingSession !== undefined
        ? await resolveBillingSessionHandle({
            toolSelector: definition.billingSession,
            configResolver: defaultBillingSession,
            args,
            extra,
            bind: (target) => client.billingSession(target),
          })
        : null;
    const sessionId = supplied?.sessionId ?? defaultSessionId;

    const opened = await client.startBillingSession({
      sessionId,
      tool: definition.name,
      args,
      lineItems,
      ...(description !== undefined ? {description} : {}),
      ...(definition.paymentMethods?.length ? {paymentMethods: definition.paymentMethods} : {}),
      ...(definition.requiredBuyerFields?.length ? {requiredBuyerFields: definition.requiredBuyerFields} : {}),
      reopenClosedSession: true,
    });
    if (!opened.paid) return opened.response;

    let activeSession: BillingSession = supplied ? supplied.setCheckoutId(opened.checkout) : opened;
    let settledManually = false;

    const cancelCall = async (options: BillingSessionCancelOptions = {}): Promise<CancelCheckoutResult> => {
      const res = await activeSession.cancel(options);
      if (res.ok) settledManually = true;
      return res;
    };

    const autoCancel = (failure?: unknown) =>
      activeSession.cancel().catch((cause: unknown) => {
        throw failure === undefined
          ? cause
          : new AggregateError([failure, cause], `the handler of "${definition.name}" failed, and the cancel of its checkout failed`);
      });

    const paidCall: PaidToolCall = {
      caller: opened.caller,
      get session() {
        return activeSession;
      },
      get sessionId() {
        return activeSession.sessionId ?? opened.sessionId;
      },
      get checkoutId() {
        return activeSession.checkoutId ?? opened.checkoutId;
      },
      get checkout() {
        return activeSession.snapshot ?? opened.checkout;
      },
      mandate: opened.mandate,
      paymentReceipt: opened.paymentReceipt,
      ...(opened.paymentMethod ? {paymentMethod: opened.paymentMethod} : {}),
      buyer: opened.buyer,
      setSessionId: (id) => activeSession.setSessionId(id),
      setCheckoutId: (target) => activeSession.setCheckoutId(target),
      setBillingSession: (target) => {
        if (target instanceof BillingSession) {
          activeSession = target;
          return activeSession;
        }
        if (typeof target === 'string') return activeSession.setSessionId(target);
        activeSession = client.billingSession(target);
        return activeSession;
      },
      get: () => activeSession.get(),
      cancel: cancelCall,
    };

    let output: McpToolResult;
    try {
      output = normalizeToolResult(await handler(args, paidCall));
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      if (!settledManually) await autoCancel(err);
      throw err;
    }
    if (settledManually) return output;
    if (output.isError) {
      await autoCancel();
      return output;
    }

    const activeCheckoutId = activeSession.checkoutId ?? opened.checkoutId;
    const activeSnapshot = activeSession.snapshot ?? (await activeSession.get()) ?? opened.checkout;
    for (const line of activeSnapshot.cart.line_items) {
      if (line.price.type !== 'fixed') continue;
      const billed = await activeSession.emitCharge({
        lineItemId: line.id,
        idempotencyKey: `${activeCheckoutId}:${line.id}`,
      });
      if (billed.status !== RecordStatus.Recorded) return billed.response;
    }

    const closed = await closeWithRetry(activeSession, {
      orderId: `ord_${activeCheckoutId}`,
      proofHash: computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue}),
      content: output.content,
      ...(output.structuredContent ? {structuredContent: output.structuredContent} : {}),
    });
    return closed.ok ? output : closed.response;
  };
}
