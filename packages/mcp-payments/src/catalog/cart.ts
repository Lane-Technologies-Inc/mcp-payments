/**
 * @file `Cart`, the immutable session cart: its lines, the buyer fields that they need, the checkout that froze it,
 * and its totals. It owns the line rules. A change answers a new `Cart` or a `CartRefusal`, and never rounds or drops
 * a unit.
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import {CURRENCY} from '../definitions.js';
import type {Cart as ProtoCart, CartSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {mergeJsonExtensions, stableJson, type JsonExtensions} from '../lib/json.js';
import {WireError, buyerFieldCodec, type BuyerField} from '../lib/proto.js';
import {BasePrice, CART_LINE, DiscountPrice, cartLinePriceFromWire, computeRatedChargeBounds, type CartLinePrice, type CartMandateProduct} from './prices.js';
import {isDiscountProduct, type Product} from './products.js';

/** The line options of `Cart.line`: the quantity (1 when absent), the price and the line extensions. */
export type CartLineOptions = {
  quantity?: number;
  price: CartLinePrice;
  /** Per-line JSON data extensions merged onto `product.extensions` into `CartMandateProduct.extensions`. */
  extensions?: JsonExtensions;
};

/** One line of a `Cart` as its constructor takes it: the line snapshot and the buyer fields that its product needs. */
export type CartEntry = {product: CartMandateProduct; requiredBuyerFields?: readonly BuyerField[]};

/** What a `Cart` change answers in place of a new cart: the refusal code and its message. The cart stays unchanged. */
export type CartRefusal = {ok: false; code: 'ap2_cart_lines_conflict' | 'ap2_cart_frozen'; message: string};

const LINE_AMOUNTS: {readonly [K in CartLinePrice['type']]: readonly string[]} = {
  fixed: ['amount_cents'],
  variable: ['quote_cents'],
  recurring: ['amount_cents', 'quote_cents'],
  discount: ['amount_cents'],
};

const conflict = (message: string): CartRefusal => ({ok: false, code: 'ap2_cart_lines_conflict', message});

function merged(a: CartMandateProduct, b: CartMandateProduct): CartMandateProduct | null {
  const {quantity: qa, price: pa, ...restA} = a;
  const {quantity: qb, price: pb, ...restB} = b;
  const fa: Record<string, unknown> = {...pa};
  const fb: Record<string, unknown> = {...pb};
  if (pa.type !== pb.type || stableJson(restA) !== stableJson(restB) || stableJson(Object.keys(fa).sort()) !== stableJson(Object.keys(fb).sort())) {
    return null;
  }
  const amounts = LINE_AMOUNTS[pa.type];
  const sum: Record<string, unknown> = {...fa};
  for (const k of Object.keys(fa)) {
    if (!amounts.includes(k)) {
      if (stableJson(fa[k]) !== stableJson(fb[k])) return null;
      continue;
    }
    if (BigInt(fa[k] as number) * BigInt(qb) !== BigInt(fb[k] as number) * BigInt(qa)) return null;
    sum[k] = (fa[k] as number) + (fb[k] as number);
    if (!Number.isSafeInteger(sum[k])) return null;
  }
  return Number.isSafeInteger(qa + qb) ? {...a, quantity: qa + qb, price: cartLinePriceFromWire(sum as never)} : null;
}

function reduced(line: CartMandateProduct, quantity: number): CartMandateProduct | null {
  const fields: Record<string, unknown> = {...line.price};
  for (const k of LINE_AMOUNTS[line.price.type]) {
    if (fields[k] === undefined) continue;
    const scaled = BigInt(fields[k] as number) * BigInt(quantity);
    if (scaled % BigInt(line.quantity) !== 0n) return null;
    const next = scaled / BigInt(line.quantity);
    const inRange =
      line.price.type === 'discount'
        ? next <= -1n && next >= BigInt(Number.MIN_SAFE_INTEGER)
        : next >= 0n && next <= BigInt(Number.MAX_SAFE_INTEGER);
    if (!inRange) return null;
    fields[k] = Number(next);
  }
  return {...line, quantity, price: cartLinePriceFromWire(fields as never)};
}

/**
 * The session cart: an immutable value. The constructor computes `requiredBuyerFields`, `quotedCents` and
 * `dueNowCents` once from the lines, and freezes the cart and its lines array. `add`, `remove`, `clear` and `freeze`
 * answer a new `Cart`, or a `CartRefusal` and leave the cart unchanged; a frozen cart refuses each with
 * `ap2_cart_frozen`. A method of a `Cart` that `SessionCart` answers records nothing: only a `SessionCart` call
 * changes the stored cart.
 */
export class Cart {
  /** The lines of the cart, at most one per product id. */
  readonly products: readonly CartMandateProduct[];
  /** The union of the buyer fields that the lines need, in line order. */
  readonly requiredBuyerFields: readonly BuyerField[];
  /** The checkout that froze the cart; absent while the cart takes changes. */
  declare readonly frozenFor?: string;
  /** The budget that the buyer approves and the cart mandate signs as `maximum_total_cents`: the sum of the `quotedCents` of the line prices. */
  readonly quotedCents: number;
  /** What the cart is due now: the sum of the `dueNowCents` of the line prices. */
  readonly dueNowCents: number;
  readonly #fields: readonly (readonly BuyerField[])[];

  constructor(entries: readonly CartEntry[] = [], frozenFor?: string) {
    this.products = Object.freeze(entries.map((e) => e.product));
    this.#fields = entries.map((e) => e.requiredBuyerFields ?? []);
    this.requiredBuyerFields = Object.freeze([...new Set(this.#fields.flat())]);
    if (frozenFor !== undefined) (this as {frozenFor?: string}).frozenFor = frozenFor;
    this.quotedCents = this.products.reduce((sum, p) => {
      const next = sum + p.price.quotedCents;
      if (!Number.isSafeInteger(next)) throw new RangeError('cart quotedCents exceeds Number.MAX_SAFE_INTEGER');
      return next;
    }, 0);
    this.dueNowCents = this.products.reduce((sum, p) => {
      const next = sum + p.price.dueNowCents;
      if (!Number.isSafeInteger(next)) throw new RangeError('cart dueNowCents exceeds Number.MAX_SAFE_INTEGER');
      return next;
    }, 0);
    Object.freeze(this);
  }

  /**
   * Builds the line snapshot of `product`: it copies no `metadata`, and merges the line extensions onto the product
   * extensions. Throws `RangeError` for a quantity that is not a positive safe integer, `TypeError` for a price that is not
   * a `FixedPrice`, a `VariablePrice`, a `RecurringPrice` or a `DiscountPrice`, `TypeError` when a `DiscountPrice` is
   * attached to anything other than a `DiscountProduct` (or a `DiscountProduct` gets a non-`DiscountPrice`), and throws
   * when the extensions do not merge.
   */
  static line(product: Product, options: CartLineOptions): CartMandateProduct {
    const quantity = options.quantity ?? 1;
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new RangeError(`product "${product.id}" quantity must be a positive integer`);
    }
    if (!(options.price instanceof BasePrice)) {
      throw new TypeError(`product "${product.id}" price must be a FixedPrice, a VariablePrice, a RecurringPrice or a DiscountPrice`);
    }
    if (options.price instanceof DiscountPrice && !isDiscountProduct(product)) {
      throw new TypeError(`DiscountPrice can only be attached to a DiscountProduct (got product "${product.id}")`);
    }
    if (isDiscountProduct(product) && !(options.price instanceof DiscountPrice)) {
      throw new TypeError(`DiscountProduct "${product.id}" requires a DiscountPrice`);
    }
    const extensions = mergeJsonExtensions(product.extensions, options.extensions, `product "${product.id}" extensions`);
    return {
      product_id: product.id,
      product_version: product.version,
      title: product.title,
      ...(product.description ? {description: product.description} : {}),
      ...(extensions ? {extensions} : {}),
      quantity,
      price: options.price,
      ...(isDiscountProduct(product) ? {applies_to_product_id: product.appliesToProductId} : {}),
    };
  }

  /**
   * Adds `line` and its buyer fields. A line of a product that the cart holds merges into it only when the snapshot
   * apart from quantity and price, the price type, the price terms and the unit price of each amount are equal: the
   * quantities and the amounts add. Any other second line of the product answers `ap2_cart_lines_conflict`.
   */
  add(line: CartMandateProduct, requiredBuyerFields: readonly BuyerField[] = []): Cart | CartRefusal {
    const frozen = this.#frozen();
    if (frozen) return frozen;
    const i = this.products.findIndex((p) => p.product_id === line.product_id);
    if (i < 0) return new Cart([...this.entries(), {product: line, requiredBuyerFields}]);
    const next = merged(this.products[i]!, line);
    if (!next) {
      return conflict(
        `product "${line.product_id}" is on the cart at another price type, unit price or snapshot; remove the line and add it again`,
      );
    }
    return new Cart(this.entries().map((e, j) => (j === i ? {product: next, requiredBuyerFields: [...new Set([...this.#fields[i]!, ...requiredBuyerFields])]} : e)));
  }

  /**
   * Removes `quantity` units of the line of `productId`, or the whole line when `quantity` is absent or covers the
   * line. A partial remove scales each amount of the price to the units that stay, and answers
   * `ap2_cart_lines_conflict` when an amount would not be whole cents. Answers this cart when it holds no such line.
   */
  remove(productId: string, quantity?: number): Cart | CartRefusal {
    if (quantity !== undefined && (!Number.isSafeInteger(quantity) || quantity < 1)) {
      throw new RangeError(`product "${productId}" remove quantity must be a positive safe integer`);
    }
    const frozen = this.#frozen();
    if (frozen) return frozen;
    const i = this.products.findIndex((p) => p.product_id === productId);
    if (i < 0) return this;
    const line = this.products[i]!;
    if (quantity === undefined || quantity >= line.quantity) return new Cart(this.entries().filter((_, j) => j !== i));
    const next = reduced(line, line.quantity - quantity);
    if (!next) {
      return conflict(
        `removing ${quantity} of ${line.quantity} of product "${productId}" leaves an amount that is not whole cents; remove the line and add it again`,
      );
    }
    return new Cart(this.entries().map((e, j) => (j === i ? {...e, product: next} : e)));
  }

  /** Removes every line. */
  clear(): Cart | CartRefusal {
    return this.#frozen() ?? new Cart();
  }

  /** Freezes the cart for `checkoutId`: the cart that the checkout signs. */
  freeze(checkoutId: string): Cart | CartRefusal {
    return this.#frozen() ?? new Cart(this.entries(), checkoutId);
  }

  /**
   * @internal Builds the cart of a proto `Cart`: each line with its buyer fields, and the checkout that froze it.
   * Throws `WireError` for an entry with no line and for a field that the wire cannot hold.
   */
  static fromProto(cart: ProtoCart): Cart {
    return new Cart(
      cart.lines.map((e, i) => {
        if (!e.line) throw new WireError(`lines[${i}] needs a line`);
        return {
          product: CART_LINE.fromProto(e.line, `lines[${i}].line`),
          requiredBuyerFields: e.requiredBuyerFields.map((f, j) => buyerFieldCodec.fromProto(f, `lines[${i}].required_buyer_fields[${j}]`)),
        };
      }),
      cart.checkoutId || undefined,
    );
  }

  /** @internal Converts the cart to the proto `Cart` of `cartId`: each line with its buyer fields, and the checkout that froze it. */
  toProto(cartId: string): MessageInitShape<typeof CartSchema> {
    return {
      cartId,
      lines: this.entries().map((e) => ({line: CART_LINE.toProto(e.product), requiredBuyerFields: (e.requiredBuyerFields ?? []).map((f) => buyerFieldCodec.toProto(f))})),
      currency: CURRENCY,
      ...(this.frozenFor !== undefined ? {checkoutId: this.frozenFor} : {}),
    };
  }

  /** Answers each line with the buyer fields that its product needs, in line order. */
  entries(): CartEntry[] {
    return this.products.map((product, i) => ({product, requiredBuyerFields: this.#fields[i]!}));
  }

  #frozen(): CartRefusal | null {
    return this.frozenFor === undefined
      ? null
      : {ok: false, code: 'ap2_cart_frozen', message: `the cart is frozen for checkout "${this.frozenFor}"; a changed cart needs a new cartId`};
  }
}

/** Answers the total negative discount cents applied to `productId` across `products` (0 when none apply). */
export function discountCentsFor(products: readonly CartMandateProduct[], productId: string): number {
  let sum = 0;
  for (const line of products) {
    if (line.price.type === 'discount' && line.applies_to_product_id === productId) {
      sum += line.price.amount_cents;
    }
  }
  return sum;
}

/**
 * Validates cart-level discount invariants: every discount line must target a non-discount product present on the cart,
 * discounts on a fixed product must not exceed its fixed price, and the net quoted total of the cart must be at least
 * 0 cents. Answers a refusal message, or `null` when valid.
 */
export function cartDiscountRefusal(products: readonly CartMandateProduct[]): string | null {
  const targets = new Map<string, CartMandateProduct>();
  for (const line of products) {
    if (line.price.type !== 'discount') {
      if (line.applies_to_product_id !== undefined) {
        return `non-discount product "${line.product_id}" must not set applies_to_product_id`;
      }
      targets.set(line.product_id, line);
    }
  }
  for (const line of products) {
    if (line.price.type !== 'discount') continue;
    const targetId = line.applies_to_product_id?.trim();
    if (!targetId || !targets.has(targetId)) {
      return `discount product "${line.product_id}" applies to product "${targetId ?? ''}", which is not a non-discount product on the cart`;
    }
  }
  for (const target of targets.values()) {
    if (target.price.type === 'fixed') {
      const net = target.price.amount_cents + discountCentsFor(products, target.product_id);
      if (net < 0) {
        return `discounts on fixed product "${target.product_id}" exceed its price (${target.price.amount_cents} cents)`;
      }
    }
  }
  const quoted = products.reduce((sum, p) => sum + p.price.quotedCents, 0);
  if (quoted < 0) {
    return `cart quoted total after discounts (${quoted} cents) must be at least 0 cents`;
  }
  return null;
}

/** Input for validating and resolving one charge against a frozen cart's lines, structured unit rate, and discounts. */
export type LineChargeCheckInput = {
  readonly products: readonly CartMandateProduct[];
  readonly productId: string;
  readonly amountCents?: number;
  readonly usage?: {readonly quantity: string; readonly unit: string};
  readonly discountCents?: number;
  readonly priorDiscountCents?: number;
  readonly alreadyBilled?: boolean;
};

/** Resolved net charge amount and applied negative discount (when any), or a refusal message. */
export type LineChargeResolution =
  | {readonly ok: true; readonly amountCents: number; readonly discountCents?: number}
  | {readonly ok: false; readonly message: string};

/**
 * Validates and resolves a single charge against a frozen `CartMandate.products`: enforces fixed exactness, discount
 * line non-billability, recurring subscription routing, `VariablePrice.rate` unit & arithmetic checks, and remaining
 * `DiscountProduct` credit budgets across charges on the same line.
 */
export function validateLineCharge(input: LineChargeCheckInput): LineChargeResolution {
  const {products, productId, amountCents, usage, discountCents, priorDiscountCents = 0, alreadyBilled = false} = input;
  const line = products.find((p) => p.product_id === productId);
  if (!line) return {ok: false, message: `product "${productId}" is not on the signed cart`};
  const {price} = line;
  if (price.type === 'discount') {
    return {ok: false, message: `product "${productId}" is a discount and applies to "${line.applies_to_product_id ?? ''}"`};
  }
  if (price.type === 'recurring') {
    return {ok: false, message: `product "${productId}" is recurring; its periods bill through its subscription`};
  }
  const totalLineDiscount = discountCentsFor(products, productId);
  if (price.type === 'fixed') {
    if (alreadyBilled) return {ok: false, message: `fixed product "${productId}" is already billed`};
    const netAmount = price.amount_cents + totalLineDiscount;
    if (netAmount < 0) return {ok: false, message: `discounts on fixed product "${productId}" exceed its price`};
    if (discountCents !== undefined) {
      if (totalLineDiscount === 0) return {ok: false, message: `fixed product "${productId}" has no discount on the cart`};
      if (discountCents !== totalLineDiscount) {
        return {ok: false, message: `fixed product "${productId}" applies discount ${totalLineDiscount} cents, got ${discountCents}`};
      }
    }
    if (amountCents !== undefined && amountCents !== netAmount) {
      return {ok: false, message: `fixed product "${productId}" bills exactly ${netAmount} cents`};
    }
    return {ok: true, amountCents: netAmount, ...(totalLineDiscount < 0 ? {discountCents: totalLineDiscount} : {})};
  }
  const remainingDiscount = Math.min(0, totalLineDiscount - priorDiscountCents);
  if (price.rate) {
    if (!usage) {
      return {ok: false, message: `variable product "${productId}" declares unit rate "${price.rate.unit}" and requires usage`};
    }
    if (usage.unit !== price.rate.unit) {
      return {ok: false, message: `variable product "${productId}" bills in unit "${price.rate.unit}", got "${usage.unit}"`};
    }
    let bounds: ReturnType<typeof computeRatedChargeBounds>;
    try {
      bounds = computeRatedChargeBounds(usage.quantity, price.rate);
    } catch (err) {
      return {ok: false, message: err instanceof Error ? err.message : `invalid usage quantity for product "${productId}"`};
    }
    const appliedFor = (gross: number): number => (remainingDiscount < 0 ? -Math.min(gross, -remainingDiscount) : 0);
    if (amountCents === undefined) {
      const applied = appliedFor(bounds.defaultCents);
      if (discountCents !== undefined && discountCents !== applied) {
        return {ok: false, message: `variable product "${productId}" applies discount ${applied} cents for ${usage.quantity} ${usage.unit}, got ${discountCents}`};
      }
      return {ok: true, amountCents: bounds.defaultCents + applied, ...(applied < 0 ? {discountCents: applied} : {})};
    }
    if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
      return {ok: false, message: `variable product "${productId}" requires a non-negative integer amountCents`};
    }
    const candidates = [...new Set([Math.max(1, bounds.floorCents), Math.max(1, bounds.ceilCents)])];
    for (const gross of candidates) {
      const applied = appliedFor(gross);
      if (gross + applied === amountCents && (discountCents === undefined || applied === discountCents)) {
        return {ok: true, amountCents, ...(applied < 0 ? {discountCents: applied} : {})};
      }
    }
    const expected = bounds.defaultCents + appliedFor(bounds.defaultCents);
    return {
      ok: false,
      message: `variable product "${productId}" bills ${expected} cents for ${usage.quantity} ${usage.unit} (rate ${price.rate.unit_price_cents} cents per ${price.rate.per_units ?? 1} ${price.rate.unit}), got ${amountCents}`,
    };
  }
  if (discountCents !== undefined) {
    if (!Number.isSafeInteger(discountCents) || discountCents >= 0) {
      return {ok: false, message: `discountCents on variable product "${productId}" must be a negative integer`};
    }
    if (totalLineDiscount === 0) {
      return {ok: false, message: `variable product "${productId}" has no discount on the cart`};
    }
    if (discountCents < remainingDiscount) {
      return {ok: false, message: `discountCents (${discountCents}) exceeds remaining cart discount (${remainingDiscount}) for product "${productId}"`};
    }
  }
  if (amountCents === undefined || !Number.isSafeInteger(amountCents)) {
    return {ok: false, message: `variable product "${productId}" bills a positive integer amountCents`};
  }
  if (discountCents !== undefined && discountCents < 0) {
    if (amountCents < 0) return {ok: false, message: `variable product "${productId}" requires a non-negative integer amountCents`};
  } else if (amountCents <= 0) {
    return {ok: false, message: `variable product "${productId}" bills a positive integer amountCents`};
  }
  return {ok: true, amountCents, ...(discountCents !== undefined ? {discountCents} : {})};
}
