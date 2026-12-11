/**
 * @file `SessionCart`, the cart of one caller, and its option types (`ClearSessionCartOptions`,
 * `AddCartLineOptions`, `RemoveCartLineOptions`).
 */

import {Cart} from '../catalog/cart.js';
import {lineFields, type LineItemInput} from '../catalog/products.js';
import {ActorClient, answered, callerOf, type ActingCaller} from './base.js';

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
  caller,
  idempotencyKey: options.idempotencyKey,
  reason: options.reason,
});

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
  return Cart.fromProto(answered((await client.rpc.cart.getCart({cartId, caller})).outcome).value);
}

/**
 * The cart of one caller, keyed by a merchant-set `cartId`; `CallerClient.cart` answers it. Each method is one call
 * and answers the `Cart`, with its line items and its totals, as Lane recorded it. A refusal throws an error with its
 * `code`. With no authenticated caller, each method throws a `TypeError` with `ap2_caller_unauthenticated`.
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
}
