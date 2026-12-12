/**
 * @file `SessionCart`, the cart of one caller, its option and status types (`ClearSessionCartOptions`,
 * `AddCartLineOptions`, `RemoveCartLineOptions`, `CartStatus`, `CartStatusState`), and shared cart id resolution
 * (`CartSelector`, `resolveSharedCartId`).
 */

import {Cart} from '../catalog/cart.js';
import {lineFields, type LineItemInput} from '../catalog/products.js';
import {Checkout} from '../checkout/checkout.js';
import {ACTOR, callerToProto} from '../checkout/identities.js';
import type {CheckoutState} from '../lib/proto.js';
import {ActorClient, answered, callerOf, type ActingCaller} from './base.js';
import type {ResolveCart} from './merchant.js';

/** The lifecycle state of a shared `SessionCart`, derived from the cart and its freezing checkout when present. */
export type CartStatusState = 'open' | CheckoutState;

/** Combined snapshot of a `SessionCart` and, once frozen, the `Checkout` that froze it. */
export type CartStatus = {
  readonly cartId: string;
  readonly status: CartStatusState;
  readonly cart: Cart;
  readonly checkout: Checkout | null;
};

/** Per-tool cart selector: a custom resolver function, or `true` to use `config.resolveCart` and automatic MCP cart resolution. */
export type CartSelector<Args, Ctx> =
  | true
  | ((args: Args, extra: Ctx) => string | null | undefined | Promise<string | null | undefined>);

/** The options of a `SessionCart` call that changes the cart: an idempotency key and a reason. */
export type ClearSessionCartOptions = {
  /** Merchant-set key: a repeat of a call with the same key is one cart event. Omit it and every call is a new event. */
  idempotencyKey?: string;
  reason?: string;
};

/**
 * The options of `SessionCart.add`: one line item (catalog `productId`, inline `item`, or ad-hoc `id`/`title`) with
 * its price. `quantity` defaults to 1.
 */
export type AddCartLineOptions = ClearSessionCartOptions &
  LineItemInput & {
    tool?: string;
  };

/** The options of `SessionCart.remove`; without `quantity`, the whole line goes. */
export type RemoveCartLineOptions = ClearSessionCartOptions & {
  lineItemId: string;
  quantity?: number;
};

function cartCaller(on: ActingCaller): Extract<ActingCaller, {ok: true}> {
  if (!on.ok) throw Object.assign(new TypeError(`${on.errorCode}: ${on.message}`), {code: on.errorCode});
  return on;
}

const write = (cartId: string, caller: Extract<ActingCaller, {ok: true}>['caller'], options: ClearSessionCartOptions) => ({
  cartId,
  caller: callerToProto(caller),
  idempotencyKey: options.idempotencyKey,
  reason: options.reason,
});

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readHeaderValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const getter = (headers as {get?: unknown}).get;
  if (typeof getter === 'function') {
    return nonEmptyString((getter as (k: string) => unknown).call(headers, name));
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() !== target) continue;
    if (Array.isArray(v)) return nonEmptyString(v[0]);
    return nonEmptyString(v);
  }
  return null;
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

function extractArgCartId(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const record = args as {cart_id?: unknown; cartId?: unknown};
  return nonEmptyString(record.cart_id) ?? nonEmptyString(record.cartId);
}

/**
 * Resolves a shared cart id in priority order: explicit call override, per-tool `cart` function,
 * `createLanePayments({resolveCart})`, tool arguments (`cart_id` / `cartId`), and MCP session id (`sessionId` or
 * `Mcp-Session-Id` header).
 */
export async function resolveSharedCartId<Args, Ctx>(input: {
  explicit?: string;
  toolSelector?: CartSelector<Args, Ctx>;
  configResolver?: ResolveCart<Ctx>;
  args: Args;
  extra: Ctx;
}): Promise<string | null> {
  const explicit = nonEmptyString(input.explicit);
  if (explicit) return explicit;
  if (typeof input.toolSelector === 'function') {
    const resolved = nonEmptyString(await input.toolSelector(input.args, input.extra));
    if (resolved) return resolved;
  }
  if (input.configResolver) {
    const resolved = nonEmptyString(await input.configResolver(input.extra, input.args));
    if (resolved) return resolved;
  }
  return extractArgCartId(input.args) ?? extractMcpSessionId(input.extra);
}

async function addLine(on: ActingCaller, cartId: string, options: AddCartLineOptions): Promise<Cart> {
  if (options.productId === undefined && options.item === undefined && options.id === undefined) {
    throw new TypeError('SessionCart.add requires productId, item, or id');
  }
  const quantity = options.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new RangeError('SessionCart.add quantity must be a positive integer');
  }
  const {client, caller} = cartCaller(on);
  const res = await client.rpc.cart.addCartLine({...write(cartId, caller, options), ...lineFields(options), tool: options.tool});
  return Cart.fromProto(answered(res.outcome).value);
}

async function removeLine(on: ActingCaller, cartId: string, options: RemoveCartLineOptions): Promise<Cart> {
  const lineItemId = options.lineItemId?.trim();
  if (!lineItemId) {
    throw new TypeError('SessionCart.remove requires a non-empty lineItemId');
  }
  if (options.quantity !== undefined && (!Number.isInteger(options.quantity) || options.quantity < 1)) {
    throw new RangeError('SessionCart.remove quantity must be a positive integer');
  }
  const {client, caller} = cartCaller(on);
  const res = await client.rpc.cart.removeCartLine({...write(cartId, caller, options), lineItemId, quantity: options.quantity});
  return Cart.fromProto(answered(res.outcome).value);
}

async function clearCart(on: ActingCaller, cartId: string, options: ClearSessionCartOptions): Promise<Cart> {
  const {client, caller} = cartCaller(on);
  return Cart.fromProto(answered((await client.rpc.cart.clearCart(write(cartId, caller, options))).outcome).value);
}

async function cartItems(on: ActingCaller, cartId: string): Promise<Cart> {
  const {client, caller} = cartCaller(on);
  return Cart.fromProto(answered((await client.rpc.cart.getCart({cartId, caller: callerToProto(caller)})).outcome).value);
}

async function cartStatus(on: ActingCaller, cartId: string): Promise<CartStatus> {
  const {client, caller} = cartCaller(on);
  const cart = Cart.fromProto(answered((await client.rpc.cart.getCart({cartId, caller: callerToProto(caller)})).outcome).value);
  if (!cart.frozenFor) {
    return {cartId, status: 'open', cart, checkout: null};
  }
  const res = await client.rpc.checkout.getCheckout({checkoutId: cart.frozenFor, actor: ACTOR.toProto(caller)});
  const {checkout: protoCheckout} = answered(res.outcome).value;
  const checkout = protoCheckout ? Checkout.fromProto(protoCheckout, 'checkout') : null;
  return {
    cartId,
    status: checkout ? checkout.state : 'awaiting_approval',
    cart,
    checkout,
  };
}

/**
 * The cart of one caller, keyed by a merchant-set `cartId`; `CallerClient.cart` answers it. Each method is one call
 * (two for `status` once frozen) and answers the `Cart`, with its line items and its totals, as Lane recorded it. A
 * refusal throws an error with its `code`. With no authenticated caller, each method throws a `TypeError` with
 * `ap2_caller_unauthenticated`.
 */
export class SessionCart extends ActorClient {
  constructor(readonly cartId: string) {
    super();
  }

  /**
   * Adds one line item and answers the cart. A line item whose id the cart already holds merges into it at the same
   * price type, terms and unit price. Throws `ap2_cart_lines_conflict` for a line item of that id at any other price,
   * `ap2_cart_frozen` on a frozen cart and `ap2_product_unavailable` on an unknown catalog product.
   */
  async add(options: AddCartLineOptions): Promise<Cart> {
    return addLine(await callerOf(this), this.cartId, options);
  }

  /**
   * Removes a quantity of one line item, or the whole line when `quantity` is absent or covers the line, and answers
   * the cart. Throws `ap2_cart_lines_conflict` for a partial remove that leaves an amount that is not whole cents, and
   * `ap2_cart_frozen` on a frozen cart.
   */
  async remove(options: RemoveCartLineOptions): Promise<Cart> {
    return removeLine(await callerOf(this), this.cartId, options);
  }

  /** Removes every line item of the cart and answers the empty cart. Throws `ap2_cart_frozen` on a frozen cart. */
  async clear(options: ClearSessionCartOptions = {}): Promise<Cart> {
    return clearCart(await callerOf(this), this.cartId, options);
  }

  /** Answers the cart: its line items, what it is due now and its predicted budget. */
  async items(): Promise<Cart> {
    return cartItems(await callerOf(this), this.cartId);
  }

  /**
   * Answers the combined status of this cart (`open`, `awaiting_approval`, `authorized`, `closed`, or `cancelled`),
   * its `Cart` snapshot, and its `Checkout` when frozen.
   */
  async status(): Promise<CartStatus> {
    return cartStatus(await callerOf(this), this.cartId);
  }
}
