/**
 * @file `SessionCart`, the cart of one caller, and its option types (`ClearSessionProductsOptions`,
 * `EmitProductOptions`, `RemoveSessionProductOptions`).
 */

import {Cart} from '../catalog/cart.js';
import type {CartLinePrice} from '../catalog/prices.js';
import {lineFields, type Product, type ProductInput} from '../catalog/products.js';
import type {JsonExtensions} from '../lib/json.js';
import {ActorClient, answered, callerOf, type ActingCaller} from './base.js';

/** The options of a `SessionCart` call that changes the cart: an idempotency key and a reason. */
export type ClearSessionProductsOptions = {
  /** Merchant-set key: a repeat of a call with the same key is one cart event. Omit it and every call is a new event. */
  idempotencyKey?: string;
  reason?: string;
};

/**
 * The options of `SessionCart.add`: one line, named by `productId` or by `product` (a catalog id as text, or a
 * product object), with its price. `quantity` defaults to 1.
 */
export type EmitProductOptions = ClearSessionProductsOptions & {
  productId?: string;
  product?: string | Product | ProductInput;
  quantity?: number;
  price: CartLinePrice;
  extensions?: JsonExtensions;
  tool?: string;
};

/** The options of `SessionCart.remove`; without `quantity`, the whole line goes. */
export type RemoveSessionProductOptions = ClearSessionProductsOptions & {
  productId: string;
  quantity?: number;
};

function cartCaller(on: ActingCaller): Extract<ActingCaller, {ok: true}> {
  if (!on.ok) throw Object.assign(new TypeError(`${on.errorCode}: ${on.message}`), {code: on.errorCode});
  return on;
}

const write = (cartId: string, caller: Extract<ActingCaller, {ok: true}>['caller'], options: ClearSessionProductsOptions) => ({
  cartId,
  caller,
  idempotencyKey: options.idempotencyKey,
  reason: options.reason,
});

async function addLine(on: ActingCaller, cartId: string, options: EmitProductOptions): Promise<Cart> {
  if (options.productId === undefined && options.product === undefined) {
    throw new TypeError('SessionCart.add requires productId or product');
  }
  const quantity = options.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new RangeError('SessionCart.add quantity must be a positive integer');
  }
  const {client, caller} = cartCaller(on);
  const res = await client.rpc.cart.addCartLine({...write(cartId, caller, options), ...lineFields(options), tool: options.tool});
  return Cart.fromProto(answered(res.outcome).value);
}

async function removeLine(on: ActingCaller, cartId: string, options: RemoveSessionProductOptions): Promise<Cart> {
  const productId = options.productId?.trim();
  if (!productId) {
    throw new TypeError('SessionCart.remove requires a non-empty productId');
  }
  if (options.quantity !== undefined && (!Number.isInteger(options.quantity) || options.quantity < 1)) {
    throw new RangeError('SessionCart.remove quantity must be a positive integer');
  }
  const {client, caller} = cartCaller(on);
  const res = await client.rpc.cart.removeCartLine({...write(cartId, caller, options), productId, quantity: options.quantity});
  return Cart.fromProto(answered(res.outcome).value);
}

async function clearCart(on: ActingCaller, cartId: string, options: ClearSessionProductsOptions): Promise<Cart> {
  const {client, caller} = cartCaller(on);
  return Cart.fromProto(answered((await client.rpc.cart.clearCart(write(cartId, caller, options))).outcome).value);
}

async function cartItems(on: ActingCaller, cartId: string): Promise<Cart> {
  const {client, caller} = cartCaller(on);
  return Cart.fromProto(answered((await client.rpc.cart.getCart({cartId, caller})).outcome).value);
}

/**
 * The cart of one caller, keyed by a merchant-set `cartId`; `CallerClient.cart` answers it. Each method is one call
 * and answers the `Cart`, with its lines and its totals, as Lane recorded it. A refusal throws an error with its
 * `code`. With no authenticated caller, each method throws a `TypeError` with `ap2_caller_unauthenticated`.
 */
export class SessionCart extends ActorClient {
  constructor(readonly cartId: string) {
    super();
  }

  /**
   * Adds one product line and answers the cart. A line of a product that the cart holds merges into it at the same
   * price type, terms and unit price. Throws `ap2_cart_lines_conflict` for a line of that product at any other price,
   * `ap2_cart_frozen` on a frozen cart and `ap2_product_unavailable` on an unknown product.
   */
  async add(options: EmitProductOptions): Promise<Cart> {
    return addLine(await callerOf(this), this.cartId, options);
  }

  /**
   * Removes a quantity of one line, or the whole line when `quantity` is absent or covers the line, and answers the
   * cart. Throws `ap2_cart_lines_conflict` for a partial remove that leaves an amount that is not whole cents, and
   * `ap2_cart_frozen` on a frozen cart.
   */
  async remove(options: RemoveSessionProductOptions): Promise<Cart> {
    return removeLine(await callerOf(this), this.cartId, options);
  }

  /** Removes every line of the cart and answers the empty cart. Throws `ap2_cart_frozen` on a frozen cart. */
  async clear(options: ClearSessionProductsOptions = {}): Promise<Cart> {
    return clearCart(await callerOf(this), this.cartId, options);
  }

  /** Answers the cart: its lines, what it is due now and its quoted total. */
  async items(): Promise<Cart> {
    return cartItems(await callerOf(this), this.cartId);
  }
}
