/**
 * @file `tool`, the non-payment tool wrapper that `lane.tool` answers. Lets any MCP tool emit products onto a shared
 * `SessionCart`, inspect cart/checkout status, and emit billing events or settlement calls against an
 * already-authorized checkout without opening or freezing a cart.
 */

import type {Cart} from '../catalog/cart.js';
import type {Checkout} from '../checkout/checkout.js';
import {RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import type {ChargeUsageInput} from '../mandates/receipts.js';
import type {EmitChargeResult, EmitChargesItem} from './charges.js';
import type {CallerClient} from './clients.js';
import type {ResolveCart} from './merchant.js';
import {PaymentNotAdmitted, type ChargeRecorded} from './paid-tool.js';
import type {CheckoutPricingUpdatedResult, UpdateCheckoutPricingOptions} from './pricing.js';
import {
  resolveSharedCartId,
  type AddCartLineOptions,
  type CartSelector,
  type CartStatus,
  type SessionCart,
} from './session-cart.js';
import type {
  CancelCheckoutOptions,
  CancelCheckoutResult,
  CloseCheckoutOptions,
  CloseCheckoutResult,
} from './settlement.js';

/** The definition of a non-payment tool: what `registerTools` reads and an optional default `cart` selector. */
export type ToolDefinition<Args, Ctx> = {
  name: string;
  description?: string;
  /** The JSON Schema of the arguments, as the server lists it in `tools/list`. */
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Optional default cart id selector used by `ctx.cart()`, `ctx.cartStatus()`, `ctx.emitProduct()`, and `ctx.charge()`. */
  cart?: CartSelector<Args, Ctx>;
};

/** One product line staged onto a mutable `SessionCart` via `ctx.emitProduct`, with optional `cartId` override. */
export type ToolProductInput = AddCartLineOptions & {
  cartId?: string;
};

/**
 * The options of `ctx.charge` inside a `lane.tool` handler: targets an already-authorized checkout by `checkoutId` or
 * `cartId` (defaulting to the resolved shared cart) and requires a non-empty `idempotencyKey`.
 */
export type ToolChargeOptions = {
  checkoutId?: string;
  cartId?: string;
  lineItemId?: string;
  usage?: ChargeUsageInput;
  discountCents?: number;
  idempotencyKey: string;
  reason?: string;
  follows?: string;
};

/**
 * The cart, status, billing, and settlement helpers passed to a `lane.tool` handler. Exposes no `openCheckout` or
 * `requirePayment`, so a non-payment tool never freezes a cart or starts an initial payment handoff.
 */
export type ToolCall = {
  /** Answers the `SessionCart` for `cartId` (or the resolved shared cart when omitted). */
  cart(cartId?: string): SessionCart;
  /** Answers the combined status (`open`, `awaiting_approval`, `authorized`, `closed`, or `cancelled`), `Cart`, and `Checkout` (when frozen) of the shared cart. */
  cartStatus(cartId?: string): Promise<CartStatus>;
  /** Emits one product line onto a mutable cart without opening a checkout, tagging `tool` with this tool's name. */
  emitProduct(input: ToolProductInput): Promise<Cart>;
  /**
   * Emits one billing event against an already-authorized checkout and answers the recorded charge. Never opens or
   * freezes a cart: an unapproved cart refuses with `ap2_mandate_missing` via `PaymentNotAdmitted`.
   */
  charge(amountCents: number | undefined, options: ToolChargeOptions): Promise<ChargeRecorded>;
  /** Emits a batch of billing events against already-authorized checkouts. Never opens a checkout. */
  emitCharges(charges: readonly EmitChargesItem[]): Promise<EmitChargeResult[]>;
  /** Adjusts variable pricing or budget estimates on an authorized checkout; throws `PaymentNotAdmitted` if refused or reauthorization is required. */
  updatePricing(options: UpdateCheckoutPricingOptions): Promise<CheckoutPricingUpdatedResult>;
  /** Closes an authorized checkout with order confirmation and optional delivery proof. */
  closeCheckout(options: CloseCheckoutOptions): Promise<CloseCheckoutResult>;
  /** Cancels an open checkout and releases its hold. */
  cancelCheckout(options: CancelCheckoutOptions): Promise<CancelCheckoutResult>;
  /** Reads an existing checkout owned by the caller, or `null` when absent. */
  getCheckout(checkoutId: string): Promise<Checkout | null>;
};

/** The handler of a `lane.tool`: runs freely with cart, status, and post-authorization billing helpers. */
export type ToolHandler<Args> = (args: Args, ctx: ToolCall) => Promise<McpToolResult>;

/**
 * Answers the MCP handler for a non-payment tool. Unlike `paidTool`, it never calls `openCheckout` or freezes a cart:
 * the handler runs immediately and can emit products into a shared `SessionCart`, check cart/checkout status, emit
 * billing events against an already-authorized checkout, update variable pricing, or close/cancel a checkout. A
 * `PaymentNotAdmitted` thrown by `ctx.charge` or `ctx.updatePricing` is caught and returned as its MCP result.
 */
export function tool<Args, Ctx>(
  callerOf: (extra: Ctx) => CallerClient,
  definition: ToolDefinition<Args, Ctx>,
  handler: ToolHandler<Args>,
  defaultCart?: ResolveCart<Ctx>,
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  return async (args, extra) => {
    const client = callerOf(extra);
    const defaultCartId = await resolveSharedCartId({
      toolSelector: definition.cart,
      configResolver: defaultCart,
      args,
      extra,
    });
    const resolveCartId = (explicit?: string): string => {
      const raw = explicit !== undefined ? explicit : defaultCartId;
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) {
        throw new TypeError(
          `tool "${definition.name}" requires a cartId (pass cartId, definition.cart, config.resolveCart, args.cart_id, or an MCP sessionId)`,
        );
      }
      return trimmed;
    };

    const cart = (cartId?: string): SessionCart => client.cart(resolveCartId(cartId));
    const cartStatus = (cartId?: string): Promise<CartStatus> => cart(cartId).status();

    const emitProduct = async (input: ToolProductInput): Promise<Cart> => {
      const {cartId, ...line} = input;
      return cart(cartId).add({...line, tool: line.tool ?? definition.name});
    };

    const charge = async (
      amountCents: number | undefined,
      options: ToolChargeOptions,
    ): Promise<ChargeRecorded> => {
      const idempotencyKey = typeof options?.idempotencyKey === 'string' ? options.idempotencyKey.trim() : '';
      if (!idempotencyKey) {
        throw new TypeError(`tool "${definition.name}" charge requires a non-empty options.idempotencyKey`);
      }
      if (options.checkoutId !== undefined && options.cartId !== undefined) {
        throw new TypeError(`tool "${definition.name}" charge accepts either checkoutId or cartId, not both`);
      }
      const common = {
        ...(options.lineItemId !== undefined ? {lineItemId: options.lineItemId} : {}),
        ...(amountCents !== undefined ? {amountCents} : {}),
        ...(options.usage !== undefined ? {usage: options.usage} : {}),
        ...(options.discountCents !== undefined ? {discountCents: options.discountCents} : {}),
        idempotencyKey,
        ...(options.reason ? {reason: options.reason} : {}),
        ...(options.follows ? {follows: options.follows} : {}),
      };
      let res: EmitChargeResult;
      if (options.checkoutId !== undefined) {
        const checkoutId = options.checkoutId.trim();
        if (!checkoutId) {
          throw new TypeError(`tool "${definition.name}" charge requires a non-empty checkoutId`);
        }
        res = await client.emitCharge({...common, checkoutId});
      } else {
        const cartId = resolveCartId(options.cartId);
        const batch = await client.emitCharges([{...common, cartId}]);
        res = batch[0]!;
      }
      if (res.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(res);
      return res;
    };

    const updatePricing = async (
      options: UpdateCheckoutPricingOptions,
    ): Promise<CheckoutPricingUpdatedResult> => {
      const res = await client.updateCheckoutPricing(options);
      if (res.status !== 'updated') throw new PaymentNotAdmitted(res);
      return res;
    };

    try {
      return await handler(args, {
        cart,
        cartStatus,
        emitProduct,
        charge,
        emitCharges: (charges) => client.emitCharges(charges),
        updatePricing,
        closeCheckout: (options) => client.closeCheckout(options),
        cancelCheckout: (options) => client.cancelCheckout(options),
        getCheckout: (checkoutId) => client.getCheckout(checkoutId),
      });
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      throw err;
    }
  };
}
