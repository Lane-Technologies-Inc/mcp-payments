/**
 * @file `Cart`, the immutable session cart: its line items, the buyer fields that they need, the checkout that froze it,
 * and its totals. It owns the line rules. A change answers a new `Cart` or a `CartRefusal`, and never rounds or drops
 * a unit.
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {Cart as ProtoCart, CartSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {CURRENCY} from '../definitions.js';
import {mergeJsonExtensions, stableJson, type JsonExtensions} from '../lib/json.js';
import {WireError, buyerFieldCodec, type BuyerField} from '../lib/proto.js';
import {
  BasePrice,
  DiscountPrice,
  LINE_ITEM,
  computeRatedChargeBounds,
  lineItemPriceFromWire,
  type LineItem,
  type LineItemPrice,
} from './prices.js';
import {isDiscountProduct, type Product} from './products.js';

/** The line options of `Cart.line`: the quantity (1 when absent), the price and the line extensions. */
export type CartLineOptions = {
  quantity?: number;
  price: LineItemPrice;
  /** Per-line JSON data extensions merged onto `product.extensions` into `LineItem.extensions`. */
  extensions?: JsonExtensions;
};

/** One line of a `Cart` as its constructor takes it: the line item snapshot and the buyer fields that it needs. */
export type CartEntry = {lineItem: LineItem; requiredBuyerFields?: readonly BuyerField[]};

/** What a `Cart` change answers in place of a new cart: the refusal code and its message. The cart stays unchanged. */
export type CartRefusal = {ok: false; code: 'ap2_cart_lines_conflict' | 'ap2_cart_frozen'; message: string};

const LINE_AMOUNTS: {readonly [K in LineItemPrice['type']]: readonly string[]} = {
  fixed: ['amount_cents'],
  variable: ['quote_cents'],
  recurring: ['amount_cents', 'quote_cents'],
  discount: ['amount_cents'],
};

const conflict = (message: string): CartRefusal => ({ok: false, code: 'ap2_cart_lines_conflict', message});

function merged(a: LineItem, b: LineItem): LineItem | null {
  const {quantity: qa, price: pa, ...restA} = a;
  const {quantity: qb, price: pb, ...restB} = b;
  if (pa.type === 'variable' && (pa.estimated_units !== undefined || (pb.type === 'variable' && pb.estimated_units !== undefined))) {
    return null;
  }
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
  return Number.isSafeInteger(qa + qb) ? {...a, quantity: qa + qb, price: lineItemPriceFromWire(sum as never)} : null;
}

function reduced(line: LineItem, quantity: number): LineItem | null {
  if (line.price.type === 'variable' && line.price.estimated_units !== undefined) {
    return null;
  }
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
  return {...line, quantity, price: lineItemPriceFromWire(fields as never)};
}

/**
 * The session cart: an immutable value. The constructor computes `requiredBuyerFields`, `predictedBudgetCents` and
 * `dueNowCents` once from the line items, and freezes the cart and its line items array. `add`, `remove`, `clear` and
 * `freeze` answer a new `Cart`, or a `CartRefusal` and leave the cart unchanged; a frozen cart refuses each with
 * `ap2_cart_frozen`. A method of a `Cart` that `SessionCart` answers records nothing: only a `SessionCart` call
 * changes the stored cart.
 */
export class Cart {
  /** The line items of the cart, at most one per line item id. */
  readonly lineItems: readonly LineItem[];
  /** The union of the buyer fields that the line items need, in line order. */
  readonly requiredBuyerFields: readonly BuyerField[];
  /** The checkout that froze the cart; absent while the cart takes changes. */
  declare readonly frozenFor?: string;
  /** The predicted budget derived from the line items: the sum of the `quotedCents` of the line prices. */
  readonly predictedBudgetCents: number;
  /** What the cart is due now: the sum of the `dueNowCents` of the line prices. */
  readonly dueNowCents: number;
  readonly #fields: readonly (readonly BuyerField[])[];

  constructor(entries: readonly CartEntry[] = [], frozenFor?: string) {
    this.lineItems = Object.freeze(entries.map((e) => e.lineItem));
    this.#fields = entries.map((e) => e.requiredBuyerFields ?? []);
    this.requiredBuyerFields = Object.freeze([...new Set(this.#fields.flat())]);
    if (frozenFor !== undefined) (this as {frozenFor?: string}).frozenFor = frozenFor;
    this.predictedBudgetCents = this.lineItems.reduce((sum, p) => {
      const next = sum + p.price.quotedCents;
      if (!Number.isSafeInteger(next)) throw new RangeError('cart predictedBudgetCents exceeds Number.MAX_SAFE_INTEGER');
      return next;
    }, 0);
    this.dueNowCents = this.lineItems.reduce((sum, p) => {
      const next = sum + p.price.dueNowCents;
      if (!Number.isSafeInteger(next)) throw new RangeError('cart dueNowCents exceeds Number.MAX_SAFE_INTEGER');
      return next;
    }, 0);
    Object.freeze(this);
  }

  /**
   * Builds the line item snapshot of `product`: it copies no `metadata`, and merges the line extensions onto the
   * product extensions. Throws `RangeError` for a quantity that is not a positive safe integer, `TypeError` for a
   * price that is not a `FixedPrice`, a `VariablePrice`, a `RecurringPrice` or a `DiscountPrice`, `TypeError` when a
   * `DiscountPrice` is attached to anything other than a `DiscountProduct` (or a `DiscountProduct` gets a
   * non-`DiscountPrice`), and throws when the extensions do not merge.
   */
  static line(product: Product, options: CartLineOptions): LineItem {
    const quantity = options.quantity ?? 1;
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new RangeError(`line item "${product.id}" quantity must be a positive integer`);
    }
    if (!(options.price instanceof BasePrice)) {
      throw new TypeError(`line item "${product.id}" price must be a FixedPrice, a VariablePrice, a RecurringPrice or a DiscountPrice`);
    }
    if (options.price instanceof DiscountPrice && !isDiscountProduct(product)) {
      throw new TypeError(`DiscountPrice can only be attached to a DiscountProduct (got item "${product.id}")`);
    }
    if (isDiscountProduct(product) && !(options.price instanceof DiscountPrice)) {
      throw new TypeError(`DiscountProduct "${product.id}" requires a DiscountPrice`);
    }
    const extensions = mergeJsonExtensions(product.extensions, options.extensions, `line item "${product.id}" extensions`);
    return {
      id: product.id,
      version: product.version,
      title: product.title,
      ...(product.description ? {description: product.description} : {}),
      ...(extensions ? {extensions} : {}),
      quantity,
      price: options.price,
      ...(isDiscountProduct(product) ? {applies_to_id: product.appliesToProductId} : {}),
    };
  }

  /**
   * Adds `line` and its buyer fields. A line item whose id the cart already holds merges into it only when the
   * snapshot apart from quantity and price, the price type, the price terms and the unit price of each amount are
   * equal: the quantities and the amounts add. Any other second line with the same id answers `ap2_cart_lines_conflict`.
   */
  add(line: LineItem, requiredBuyerFields: readonly BuyerField[] = []): Cart | CartRefusal {
    const frozen = this.#frozen();
    if (frozen) return frozen;
    const i = this.lineItems.findIndex((p) => p.id === line.id);
    if (i < 0) return new Cart([...this.entries(), {lineItem: line, requiredBuyerFields}]);
    const next = merged(this.lineItems[i]!, line);
    if (!next) {
      return conflict(
        `line item "${line.id}" is on the cart at another price type, unit price or snapshot; remove the line and add it again`,
      );
    }
    return new Cart(this.entries().map((e, j) => (j === i ? {lineItem: next, requiredBuyerFields: [...new Set([...this.#fields[i]!, ...requiredBuyerFields])]} : e)));
  }

  /**
   * Removes `quantity` units of `lineItemId`, or the whole line when `quantity` is absent or covers the line. A
   * partial remove scales each amount of the price to the units that stay, and answers `ap2_cart_lines_conflict` when
   * an amount would not be whole cents. Answers this cart when it holds no such line.
   */
  remove(lineItemId: string, quantity?: number): Cart | CartRefusal {
    if (quantity !== undefined && (!Number.isSafeInteger(quantity) || quantity < 1)) {
      throw new RangeError(`line item "${lineItemId}" remove quantity must be a positive safe integer`);
    }
    const frozen = this.#frozen();
    if (frozen) return frozen;
    const i = this.lineItems.findIndex((p) => p.id === lineItemId);
    if (i < 0) return this;
    const line = this.lineItems[i]!;
    if (quantity === undefined || quantity >= line.quantity) return new Cart(this.entries().filter((_, j) => j !== i));
    const next = reduced(line, line.quantity - quantity);
    if (!next) {
      return conflict(
        `removing ${quantity} of ${line.quantity} of line item "${lineItemId}" leaves an amount that is not whole cents; remove the line and add it again`,
      );
    }
    return new Cart(this.entries().map((e, j) => (j === i ? {...e, lineItem: next} : e)));
  }

  /** Removes every line item. */
  clear(): Cart | CartRefusal {
    return this.#frozen() ?? new Cart();
  }

  /** Freezes the cart for `checkoutId`: the cart that the checkout signs. */
  freeze(checkoutId: string): Cart | CartRefusal {
    return this.#frozen() ?? new Cart(this.entries(), checkoutId);
  }

  /**
   * @internal Builds the cart of a proto `Cart`: each line item with its buyer fields, and the checkout that froze it.
   * Throws `WireError` for an entry with no line item and for a field that the wire cannot hold.
   */
  static fromProto(cart: ProtoCart): Cart {
    return new Cart(
      cart.lineItems.map((e, i) => {
        if (!e.lineItem) throw new WireError(`line_items[${i}] needs a line_item`);
        return {
          lineItem: LINE_ITEM.fromProto(e.lineItem, `line_items[${i}].line_item`),
          requiredBuyerFields: e.requiredBuyerFields.map((f, j) => buyerFieldCodec.fromProto(f, `line_items[${i}].required_buyer_fields[${j}]`)),
        };
      }),
      cart.checkoutId || undefined,
    );
  }

  /** @internal Converts the cart to the proto `Cart` of `cartId`: each line item with its buyer fields, and the checkout that froze it. */
  toProto(cartId: string): MessageInitShape<typeof CartSchema> {
    return {
      cartId,
      lineItems: this.entries().map((e) => ({lineItem: LINE_ITEM.toProto(e.lineItem), requiredBuyerFields: (e.requiredBuyerFields ?? []).map((f) => buyerFieldCodec.toProto(f))})),
      currency: CURRENCY,
      ...(this.frozenFor !== undefined ? {checkoutId: this.frozenFor} : {}),
    };
  }

  /** Answers each line item with the buyer fields that it needs, in line order. */
  entries(): CartEntry[] {
    return this.lineItems.map((lineItem, i) => ({lineItem, requiredBuyerFields: this.#fields[i]!}));
  }

  #frozen(): CartRefusal | null {
    return this.frozenFor === undefined
      ? null
      : {ok: false, code: 'ap2_cart_frozen', message: `the cart is frozen for checkout "${this.frozenFor}"; a changed cart needs a new cartId`};
  }
}

/** Answers the total negative discount cents applied to `lineItemId` across `lineItems` (0 when none apply). */
export function discountCentsFor(lineItems: readonly LineItem[], lineItemId: string): number {
  let sum = 0;
  for (const line of lineItems) {
    if (line.price.type === 'discount' && line.applies_to_id === lineItemId) {
      sum += line.price.amount_cents;
    }
  }
  return sum;
}

/**
 * Validates cart-level discount invariants: every discount line must target a non-discount line item present on the
 * cart, discounts on a fixed line item must not exceed its fixed price, and the net predicted total of the cart must
 * be at least 0 cents. Answers a refusal message, or `null` when valid.
 */
export function cartDiscountRefusal(lineItems: readonly LineItem[]): string | null {
  const targets = new Map<string, LineItem>();
  for (const line of lineItems) {
    if (line.price.type !== 'discount') {
      if (line.applies_to_id !== undefined) {
        return `non-discount line item "${line.id}" must not set applies_to_id`;
      }
      targets.set(line.id, line);
    }
  }
  for (const line of lineItems) {
    if (line.price.type !== 'discount') continue;
    const targetId = line.applies_to_id?.trim();
    if (!targetId || !targets.has(targetId)) {
      return `discount line item "${line.id}" applies to line item "${targetId ?? ''}", which is not a non-discount line item on the cart`;
    }
  }
  for (const target of targets.values()) {
    if (target.price.type === 'fixed') {
      const net = target.price.amount_cents + discountCentsFor(lineItems, target.id);
      if (net < 0) {
        return `discounts on fixed line item "${target.id}" exceed its price (${target.price.amount_cents} cents)`;
      }
    }
  }
  const predicted = lineItems.reduce((sum, p) => sum + p.price.quotedCents, 0);
  if (predicted < 0) {
    return `cart predicted total after discounts (${predicted} cents) must be at least 0 cents`;
  }
  return null;
}

/** Input for validating and resolving one charge against a frozen cart's line items, structured unit rate, and discounts. */
export type LineChargeCheckInput = {
  readonly lineItems: readonly LineItem[];
  readonly lineItemId?: string;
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
 * Validates and resolves a single charge against a frozen `CartMandate.line_items`: supports budget-only checkouts
 * (`lineItems.length === 0`, no `lineItemId`, positive `amountCents`) and line-item checkouts (enforcing fixed
 * exactness, discount line non-billability, recurring subscription routing, `VariablePrice.rate` unit & arithmetic
 * checks, and remaining `DiscountProduct` credit budgets across charges on the same line).
 */
export function validateLineCharge(input: LineChargeCheckInput): LineChargeResolution {
  const {lineItems, lineItemId, amountCents, usage, discountCents, priorDiscountCents = 0, alreadyBilled = false} = input;
  if (lineItems.length === 0) {
    if (lineItemId !== undefined && lineItemId.trim() !== '') {
      return {ok: false, message: `line item "${lineItemId}" is not on the signed cart`};
    }
    if (discountCents !== undefined) {
      return {ok: false, message: 'budget-only checkout has no line item discounts'};
    }
    if (amountCents === undefined || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return {ok: false, message: 'budget-only checkout charge requires a positive integer amountCents'};
    }
    return {ok: true, amountCents};
  }
  if (!lineItemId) {
    return {ok: false, message: 'line_item_id is required when the signed cart declares line items'};
  }
  const line = lineItems.find((p) => p.id === lineItemId);
  if (!line) return {ok: false, message: `line item "${lineItemId}" is not on the signed cart`};
  const {price} = line;
  if (price.type === 'discount') {
    return {ok: false, message: `line item "${lineItemId}" is a discount and applies to "${line.applies_to_id ?? ''}"`};
  }
  if (price.type === 'recurring') {
    return {ok: false, message: `line item "${lineItemId}" is recurring; its periods bill through its subscription`};
  }
  const totalLineDiscount = discountCentsFor(lineItems, lineItemId);
  if (price.type === 'fixed') {
    if (alreadyBilled) return {ok: false, message: `fixed line item "${lineItemId}" is already billed`};
    const netAmount = price.amount_cents + totalLineDiscount;
    if (netAmount < 0) return {ok: false, message: `discounts on fixed line item "${lineItemId}" exceed its price`};
    if (discountCents !== undefined) {
      if (totalLineDiscount === 0) return {ok: false, message: `fixed line item "${lineItemId}" has no discount on the cart`};
      if (discountCents !== totalLineDiscount) {
        return {ok: false, message: `fixed line item "${lineItemId}" applies discount ${totalLineDiscount} cents, got ${discountCents}`};
      }
    }
    if (amountCents !== undefined && amountCents !== netAmount) {
      return {ok: false, message: `fixed line item "${lineItemId}" bills exactly ${netAmount} cents`};
    }
    return {ok: true, amountCents: netAmount, ...(totalLineDiscount < 0 ? {discountCents: totalLineDiscount} : {})};
  }
  const remainingDiscount = Math.min(0, totalLineDiscount - priorDiscountCents);
  if (price.rate) {
    if (!usage) {
      return {ok: false, message: `variable line item "${lineItemId}" declares unit rate "${price.rate.unit}" and requires usage`};
    }
    if (usage.unit !== price.rate.unit) {
      return {ok: false, message: `variable line item "${lineItemId}" bills in unit "${price.rate.unit}", got "${usage.unit}"`};
    }
    let bounds: ReturnType<typeof computeRatedChargeBounds>;
    try {
      bounds = computeRatedChargeBounds(usage.quantity, price.rate);
    } catch (err) {
      return {ok: false, message: err instanceof Error ? err.message : `invalid usage quantity for line item "${lineItemId}"`};
    }
    const appliedFor = (gross: number): number => (remainingDiscount < 0 ? -Math.min(gross, -remainingDiscount) : 0);
    if (amountCents === undefined) {
      const applied = appliedFor(bounds.defaultCents);
      if (discountCents !== undefined && discountCents !== applied) {
        return {ok: false, message: `variable line item "${lineItemId}" applies discount ${applied} cents for ${usage.quantity} ${usage.unit}, got ${discountCents}`};
      }
      return {ok: true, amountCents: bounds.defaultCents + applied, ...(applied < 0 ? {discountCents: applied} : {})};
    }
    if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
      return {ok: false, message: `variable line item "${lineItemId}" requires a non-negative integer amountCents`};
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
      message: `variable line item "${lineItemId}" bills ${expected} cents for ${usage.quantity} ${usage.unit} (rate ${price.rate.unit_price_cents} cents per ${price.rate.per_units ?? 1} ${price.rate.unit}), got ${amountCents}`,
    };
  }
  if (discountCents !== undefined) {
    if (!Number.isSafeInteger(discountCents) || discountCents >= 0) {
      return {ok: false, message: `discountCents on variable line item "${lineItemId}" must be a negative integer`};
    }
    if (totalLineDiscount === 0) {
      return {ok: false, message: `variable line item "${lineItemId}" has no discount on the cart`};
    }
    if (discountCents < remainingDiscount) {
      return {ok: false, message: `discountCents (${discountCents}) exceeds remaining cart discount (${remainingDiscount}) for line item "${lineItemId}"`};
    }
  }
  if (amountCents === undefined || !Number.isSafeInteger(amountCents)) {
    return {ok: false, message: `variable line item "${lineItemId}" bills a positive integer amountCents`};
  }
  if (discountCents !== undefined && discountCents < 0) {
    if (amountCents < 0) return {ok: false, message: `variable line item "${lineItemId}" requires a non-negative integer amountCents`};
  } else if (amountCents <= 0) {
    return {ok: false, message: `variable line item "${lineItemId}" bills a positive integer amountCents`};
  }
  return {ok: true, amountCents, ...(discountCents !== undefined ? {discountCents} : {})};
}

/** One merchant submission or adjustment to a variable line item's estimated price, without emitting a billing event. */
export type VariablePriceAdjustment = {
  readonly lineItemId: string;
  readonly quoteCents?: number;
  readonly estimatedUnits?: string;
};

/** Input for validating and applying variable line item price adjustments against a frozen cart. */
export type PricingUpdateCheckInput = {
  readonly lineItems: readonly LineItem[];
  readonly currentPredictedBudgetCents: number;
  readonly currentLineQuotes?: ReadonlyMap<string, number>;
  readonly adjustments?: readonly VariablePriceAdjustment[];
  readonly predictedBudgetCents?: number;
};

/** Resolved updated predicted budget and per-line variable quote map, or a refusal message. */
export type PricingUpdateResolution =
  | {readonly ok: true; readonly predictedBudgetCents: number; readonly lineQuotes: ReadonlyMap<string, number>}
  | {readonly ok: false; readonly message: string};

/**
 * Validates and applies variable line item price adjustments (or a budget-only checkout's `predictedBudgetCents`)
 * against a frozen `CartMandate.line_items` without emitting a billing event. Rejects adjustments to fixed, recurring,
 * or discount line items and recomputes `predictedBudgetCents` with line-scoped discounts applied.
 */
export function applyVariablePriceAdjustments(input: PricingUpdateCheckInput): PricingUpdateResolution {
  const {lineItems, currentPredictedBudgetCents, adjustments = [], predictedBudgetCents} = input;
  const lineQuotes = new Map(input.currentLineQuotes ?? []);
  if (lineItems.length === 0) {
    if (adjustments.length > 0) {
      return {ok: false, message: 'budget-only checkout has no line items to adjust'};
    }
    if (predictedBudgetCents !== undefined) {
      if (!Number.isSafeInteger(predictedBudgetCents) || predictedBudgetCents < 0) {
        return {ok: false, message: 'predictedBudgetCents must be a non-negative integer'};
      }
      return {ok: true, predictedBudgetCents, lineQuotes};
    }
    return {ok: true, predictedBudgetCents: currentPredictedBudgetCents, lineQuotes};
  }
  if (predictedBudgetCents !== undefined) {
    return {
      ok: false,
      message: 'checkout declares line items; adjust variable line items via lineItemPrices instead of predictedBudgetCents',
    };
  }
  const seen = new Set<string>();
  for (const adj of adjustments) {
    const id = adj.lineItemId.trim();
    if (!id) return {ok: false, message: 'variable price adjustment requires a non-empty lineItemId'};
    if (seen.has(id)) return {ok: false, message: `duplicate variable price adjustment for line item "${id}"`};
    seen.add(id);
    const line = lineItems.find((p) => p.id === id);
    if (!line) return {ok: false, message: `line item "${id}" is not on the signed cart`};
    if (line.price.type !== 'variable') {
      return {ok: false, message: `line item "${id}" is ${line.price.type}; only variable line items can be adjusted`};
    }
    if (adj.quoteCents === undefined && adj.estimatedUnits === undefined) {
      return {ok: false, message: `variable price adjustment for line item "${id}" requires quoteCents or estimatedUnits`};
    }
    let resolvedQuote: number;
    if (adj.estimatedUnits !== undefined) {
      if (!line.price.rate) {
        return {ok: false, message: `estimatedUnits on line item "${id}" requires a variable line item with a structured rate`};
      }
      let bounds: ReturnType<typeof computeRatedChargeBounds>;
      try {
        bounds = computeRatedChargeBounds(adj.estimatedUnits, line.price.rate);
      } catch (err) {
        return {ok: false, message: err instanceof Error ? err.message : `invalid estimatedUnits for line item "${id}"`};
      }
      resolvedQuote = bounds.defaultCents;
      if (adj.quoteCents !== undefined) {
        if (!Number.isSafeInteger(adj.quoteCents) || adj.quoteCents < 0) {
          return {ok: false, message: `quoteCents for line item "${id}" must be a non-negative integer`};
        }
        if (adj.quoteCents !== resolvedQuote) {
          return {
            ok: false,
            message: `quoteCents (${adj.quoteCents}) does not match rate * estimatedUnits (${resolvedQuote}) for line item "${id}"`,
          };
        }
      }
    } else {
      if (!Number.isSafeInteger(adj.quoteCents) || adj.quoteCents! < 0) {
        return {ok: false, message: `quoteCents for line item "${id}" must be a non-negative integer`};
      }
      resolvedQuote = adj.quoteCents!;
    }
    lineQuotes.set(id, resolvedQuote);
  }
  let total = 0;
  for (const line of lineItems) {
    if (line.price.type === 'discount') continue;
    const gross = line.price.type === 'variable' ? (lineQuotes.get(line.id) ?? line.price.quotedCents) : line.price.quotedCents;
    const net = Math.max(0, gross + discountCentsFor(lineItems, line.id));
    total += net;
    if (!Number.isSafeInteger(total)) {
      return {ok: false, message: 'adjusted predictedBudgetCents exceeds Number.MAX_SAFE_INTEGER'};
    }
  }
  return {ok: true, predictedBudgetCents: total, lineQuotes};
}
