/**
 * @file The line item price classes (`BasePrice`, `FixedPrice`, `VariablePrice`, `RecurringPrice`, `DiscountPrice`),
 * the buyer-facing line item snapshot that a cart mandate signs (`LineItem`), their JSON readers, and the line item
 * protobuf helper (`LINE_ITEM`).
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import {MAX_BILLING_TERMS_LENGTH, MAX_BILLING_UNIT_LENGTH} from '../definitions.js';
import type {
  LineItem as ProtoLineItem,
  LineItemPrice as ProtoLineItemPrice,
  LineItemPriceSchema,
  LineItemSchema,
  UnitRate as ProtoUnitRate,
} from '@getonlane/mcp-payments-proto/common/v1';
import type {JsonExtensions} from '../lib/json.js';
import {WireError, centsFromProto, jsonObject, recurrenceFrequencyCodec, type PeriodFrequency} from '../lib/proto.js';

const cents = (v: unknown, least: 0 | 1): v is number => Number.isSafeInteger(v) && (v as number) >= least;
const negativeCents = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) < 0;
const optionalCents = (v: unknown) => v === undefined || cents(v, 0);
const terms = (v: unknown) => typeof v === 'string' && v.length >= 1 && v.length <= MAX_BILLING_TERMS_LENGTH && /\S/.test(v);
const unitText = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= MAX_BILLING_UNIT_LENGTH && v.trim() === v;
const period = (v: unknown): v is PeriodFrequency => (recurrenceFrequencyCodec.values as readonly unknown[]).includes(v);

const DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.(\d{1,9}))?$/;

/** Structured unit rate for a linearly metered `VariablePrice` line item (e.g. 20 cents per 1 `gpu_minute`, or 2 cents per 1000 `token`). */
export type VariableUnitRate = {
  /** Machine-readable billing unit (e.g. `gpu_minute`, `token`, `request`), 1 to 64 non-blank characters. */
  readonly unit: string;
  /** Price in positive integer cents per `per_units` units (`>= 1`). */
  readonly unit_price_cents: number;
  /** Number of units that `unit_price_cents` covers; defaults to 1 when absent (`>= 1`). */
  readonly per_units?: number;
};

/** Exact parsed positive decimal quantity (`digits / 10^scale`) and its canonical decimal string. */
export type ParsedDecimalQuantity = {
  readonly digits: bigint;
  readonly scale: number;
  readonly canonical: string;
};

/**
 * Parses a strictly positive decimal quantity string (up to 9 fractional digits) into exact `BigInt` components and
 * its canonical form (with trailing fractional zeros stripped). Answers `null` for an invalid or zero value.
 */
export function parsePositiveDecimal(value: unknown): ParsedDecimalQuantity | null {
  if (typeof value !== 'string') return null;
  const match = DECIMAL_RE.exec(value);
  if (!match) return null;
  const [intPart, rawFrac = ''] = value.split('.');
  const fracPart = rawFrac.replace(/0+$/, '');
  const digits = BigInt(`${intPart}${fracPart}`);
  if (digits <= 0n) return null;
  const canonical = fracPart ? `${intPart}.${fracPart}` : intPart!;
  return {digits, scale: fracPart.length, canonical};
}

/** Formats exact `BigInt` decimal digits at `scale` fractional places with trailing fractional zeros stripped. */
function formatDecimal(digits: bigint, scale: number): string {
  if (scale === 0) return digits.toString();
  const raw = digits.toString().padStart(scale + 1, '0');
  const intPart = raw.slice(0, raw.length - scale);
  const fracPart = raw.slice(raw.length - scale).replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/** Adds one or more strictly positive decimal quantity strings exactly without floating-point drift. */
export function addDecimalQuantities(values: readonly string[]): string {
  if (values.length === 0) throw new RangeError('addDecimalQuantities requires at least one quantity');
  const parsed = values.map((v) => {
    const p = parsePositiveDecimal(v);
    if (!p) throw new RangeError(`invalid decimal quantity "${v}"`);
    return p;
  });
  const maxScale = Math.max(...parsed.map((p) => p.scale));
  let sum = 0n;
  for (const p of parsed) {
    sum += p.digits * 10n ** BigInt(maxScale - p.scale);
  }
  return formatDecimal(sum, maxScale);
}

/** Exact integer-cent bounds (`floorCents`, `ceilCents`, and half-up `defaultCents`) for `quantity` billed at `rate`. */
export type RatedChargeBounds = {
  readonly floorCents: number;
  readonly ceilCents: number;
  readonly defaultCents: number;
};

/**
 * Computes exact gross integer-cent bounds for billing `quantity` units under a structured `VariableUnitRate`.
 * Throws `RangeError` when `quantity` is not a valid positive decimal string or when the result exceeds
 * `Number.MAX_SAFE_INTEGER`.
 */
export function computeRatedChargeBounds(quantity: string, rate: VariableUnitRate): RatedChargeBounds {
  const parsed = parsePositiveDecimal(quantity);
  if (!parsed) throw new RangeError(`invalid usage quantity "${quantity}"`);
  const perUnits = BigInt(rate.per_units ?? 1);
  const num = parsed.digits * BigInt(rate.unit_price_cents);
  const den = 10n ** BigInt(parsed.scale) * perUnits;
  const floor = num / den;
  const ceil = (num + den - 1n) / den;
  if (ceil > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('rated charge amount exceeds Number.MAX_SAFE_INTEGER');
  }
  const rounded = (2n * num + den) / (2n * den);
  const def = rounded > 0n ? rounded : 1n;
  return {floorCents: Number(floor), ceilCents: Number(ceil), defaultCents: Number(def)};
}

function normalizeUnitRate(rate: VariableUnitRate | undefined): VariableUnitRate | undefined {
  if (rate === undefined) return undefined;
  if (typeof rate !== 'object' || rate === null) {
    throw new RangeError('variable rate must be an object with unit and positive integer unit_price_cents');
  }
  const {unit, unit_price_cents, per_units} = rate;
  if (!unitText(unit) || !cents(unit_price_cents, 1) || (per_units !== undefined && !cents(per_units, 1))) {
    throw new RangeError(
      `variable rate needs unit of 1 to ${MAX_BILLING_UNIT_LENGTH} non-blank characters, positive integer unit_price_cents, and optional positive integer per_units`,
    );
  }
  return Object.freeze({unit, unit_price_cents, ...(per_units !== undefined ? {per_units} : {})});
}

function unitRateFromProto(rate: ProtoUnitRate | undefined, field: string): VariableUnitRate | undefined {
  if (!rate) return undefined;
  return {
    unit: rate.unit,
    unit_price_cents: centsFromProto(rate.unitPriceCents, `${field}.unit_price_cents`),
    ...(rate.perUnits !== undefined ? {per_units: centsFromProto(rate.perUnits, `${field}.per_units`)} : {}),
  };
}

/**
 * The base class of the four line item prices. Its constructor sets `type` and then the wire fields as own properties,
 * in the order given, and freezes the instance. A subclass checks its fields in its own constructor and throws
 * `RangeError` before it calls this one, and declares the bodies of `quotedCents` and `dueNowCents`.
 */
export abstract class BasePrice<T extends string> {
  readonly #constructed = true;
  /** How the merchant bills the line item. */
  declare readonly type: T;

  protected constructor(type: T, fields: object) {
    void this.#constructed;
    Object.assign(this, {type}, fields);
    Object.freeze(this);
  }

  /** What the line item counts toward the predicted cart budget, in integer cents. */
  abstract get quotedCents(): number;

  /** What the line item is due now, in integer cents. */
  abstract get dueNowCents(): number;

  /** @internal Converts the price to its proto `LineItemPrice`. */
  abstract toProto(): MessageInitShape<typeof LineItemPriceSchema>;

  /**
   * @internal Builds the price class of a proto `LineItemPrice`. Throws `WireError` for a price with no member, for
   * unsafe cents and for an unknown frequency, and `RangeError` for a price that its class refuses.
   */
  static fromProto(price: ProtoLineItemPrice | undefined, field = 'price'): LineItemPrice {
    const quote = (q: bigint | undefined) => (q === undefined ? {} : {quote_cents: centsFromProto(q, `${field}.quote_cents`)});
    switch (price?.type.case) {
      case 'fixed':
        return new FixedPrice({amount_cents: centsFromProto(price.type.value.amountCents, `${field}.amount_cents`)});
      case 'variable': {
        const rate = unitRateFromProto(price.type.value.rate, `${field}.rate`);
        return new VariablePrice({
          billing_terms: price.type.value.billingTerms,
          ...quote(price.type.value.quoteCents),
          ...(rate ? {rate} : {}),
          ...(price.type.value.estimatedUnits !== undefined ? {estimated_units: price.type.value.estimatedUnits} : {}),
        });
      }
      case 'recurring': {
        const r = price.type.value;
        return new RecurringPrice({
          amount_cents: centsFromProto(r.amountCents, `${field}.amount_cents`),
          frequency: recurrenceFrequencyCodec.fromProto(r.frequency, `${field}.frequency`),
          ...quote(r.quoteCents),
        });
      }
      case 'discount':
        return new DiscountPrice({amount_cents: centsFromProto(price.type.value.amountCents, `${field}.amount_cents`)});
      default:
        throw new WireError(`${field} needs exactly one of fixed, variable, recurring and discount`);
    }
  }
}

const quoteToProto = (q: number | undefined) => (q === undefined ? {} : {quoteCents: BigInt(q)});

/** The price of a line item with one known amount. The constructor throws `RangeError` for an amount that is not integer cents of zero or more. */
export class FixedPrice extends BasePrice<'fixed'> {
  /** The amount of the whole line item for its `quantity`; not a unit price. A charge bills exactly this amount. */
  declare readonly amount_cents: number;

  constructor(fields: {amount_cents: number}) {
    const {amount_cents} = fields ?? {};
    if (!cents(amount_cents, 0)) throw new RangeError('fixed amount_cents must be a non-negative integer');
    super('fixed', {amount_cents});
  }

  /** What the line item counts toward the predicted cart budget: `amount_cents`. */
  get quotedCents(): number {
    return this.amount_cents;
  }

  /** What the line item is due now: `amount_cents`. */
  get dueNowCents(): number {
    return this.amount_cents;
  }

  /** @internal Converts the price to its proto `LineItemPrice`: the `fixed` member. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    return {type: {case: 'fixed', value: {amountCents: BigInt(this.amount_cents)}}};
  }
}

/**
 * The price of a line item whose amount the merchant learns only when it bills, for example usage or a dynamic fee.
 * The constructor throws `RangeError` for billing terms that are not 1 to 280 characters with one non-space character,
 * a `quote_cents` that is not integer cents of zero or more, a `rate` whose `unit`, `unit_price_cents`, or `per_units`
 * is invalid, or an `estimated_units` that is not a positive decimal string or is supplied without `rate`.
 */
export class VariablePrice extends BasePrice<'variable'> {
  /** Plain text the wallet shows the buyer, for example "$0.20 per GPU minute, billed as used"; 1 to 280 characters. */
  declare readonly billing_terms: string;
  /** The estimate of the merchant of what the line item will bill; it counts toward the predicted budget and caps no charge. */
  declare readonly quote_cents?: number;
  /** Optional structured unit rate (`unit`, `unit_price_cents`, optional `per_units`) checked at charge admission. */
  declare readonly rate?: VariableUnitRate;
  /**
   * Optional estimated unit quantity (positive decimal string, e.g. `"10"` or `"2.5"`) paired with `rate`.
   * When `quote_cents` is absent, contributes `round(estimated_units * unit_price_cents / per_units)` to predicted budget.
   */
  declare readonly estimated_units?: string;

  constructor(fields: {billing_terms: string; quote_cents?: number; rate?: VariableUnitRate; estimated_units?: string}) {
    const {billing_terms, quote_cents, rate, estimated_units} = fields ?? {};
    if (!terms(billing_terms) || !optionalCents(quote_cents)) {
      throw new RangeError(
        `variable needs billing_terms of 1 to ${MAX_BILLING_TERMS_LENGTH} characters and a quote_cents of zero or more integer cents`,
      );
    }
    const normalizedRate = normalizeUnitRate(rate);
    let canonicalEstimatedUnits: string | undefined;
    if (estimated_units !== undefined) {
      if (!normalizedRate) {
        throw new RangeError('variable estimated_units requires rate to be set');
      }
      const parsed = parsePositiveDecimal(estimated_units);
      if (!parsed) {
        throw new RangeError('variable estimated_units must be a positive decimal string (up to 9 fractional digits)');
      }
      computeRatedChargeBounds(parsed.canonical, normalizedRate);
      canonicalEstimatedUnits = parsed.canonical;
    }
    super('variable', {
      billing_terms,
      ...(quote_cents === undefined ? {} : {quote_cents}),
      ...(normalizedRate === undefined ? {} : {rate: normalizedRate}),
      ...(canonicalEstimatedUnits === undefined ? {} : {estimated_units: canonicalEstimatedUnits}),
    });
  }

  /**
   * What the line item counts toward the predicted cart budget: `quote_cents`, or the rated estimate from
   * `rate * estimated_units` when both are set, else 0.
   */
  get quotedCents(): number {
    if (this.quote_cents !== undefined) return this.quote_cents;
    if (this.rate !== undefined && this.estimated_units !== undefined) {
      return computeRatedChargeBounds(this.estimated_units, this.rate).defaultCents;
    }
    return 0;
  }

  /** What the line item is due now: 0, because the merchant learns its amount only when it bills. */
  get dueNowCents(): number {
    return 0;
  }

  /** @internal Converts the price to its proto `LineItemPrice`: the `variable` member. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    const rate = this.rate
      ? {
          unit: this.rate.unit,
          unitPriceCents: BigInt(this.rate.unit_price_cents),
          ...(this.rate.per_units !== undefined ? {perUnits: BigInt(this.rate.per_units)} : {}),
        }
      : undefined;
    return {
      type: {
        case: 'variable',
        value: {
          billingTerms: this.billing_terms,
          ...quoteToProto(this.quote_cents),
          ...(rate ? {rate} : {}),
          ...(this.estimated_units !== undefined ? {estimatedUnits: this.estimated_units} : {}),
        },
      },
    };
  }
}

/**
 * The price of a line item that the processor bills each period through a subscription. The constructor throws
 * `RangeError` for an amount that is not a positive integer, the frequency `ON_DEMAND`, or a `quote_cents` that is not
 * integer cents of zero or more.
 */
export class RecurringPrice extends BasePrice<'recurring'> {
  /** The amount of one period for the whole line item and its `quantity`; not a unit price. */
  declare readonly amount_cents: number;
  /** How often the line item bills one period. */
  declare readonly frequency: PeriodFrequency;
  /**
   * The estimate of the merchant of what the line item will bill over its expected term; it counts toward the predicted
   * budget, and absent counts as one period. It limits no period.
   */
  declare readonly quote_cents?: number;

  constructor(fields: {amount_cents: number; frequency: PeriodFrequency; quote_cents?: number}) {
    const {amount_cents, frequency, quote_cents} = fields ?? {};
    if (!cents(amount_cents, 1) || !period(frequency) || !optionalCents(quote_cents)) {
      throw new RangeError(
        'recurring needs a positive integer amount_cents, a frequency other than ON_DEMAND, and a quote_cents of zero or more integer cents',
      );
    }
    super('recurring', {amount_cents, frequency, ...(quote_cents === undefined ? {} : {quote_cents})});
  }

  /** What the line item counts toward the predicted cart budget: `quote_cents`, or one period, `amount_cents`, without a quote. */
  get quotedCents(): number {
    return this.quote_cents ?? this.amount_cents;
  }

  /** What the line item is due now: the first period, `amount_cents`. */
  get dueNowCents(): number {
    return this.amount_cents;
  }

  /** @internal Converts the price to its proto `LineItemPrice`: the `recurring` member. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    const value = {amountCents: BigInt(this.amount_cents), frequency: recurrenceFrequencyCodec.toProto(this.frequency), ...quoteToProto(this.quote_cents)};
    return {type: {case: 'recurring', value}};
  }
}

/**
 * The negative price of a discount or promotion line item. May only be attached to a `DiscountLineItem`. The
 * constructor throws `RangeError` for an amount that is not a strictly negative integer number of cents (`<= -1`).
 */
export class DiscountPrice extends BasePrice<'discount'> {
  /** The negative amount of the whole discount line item for its `quantity`, in integer cents (`<= -1`); not a unit price. */
  declare readonly amount_cents: number;

  constructor(fields: {amount_cents: number}) {
    const {amount_cents} = fields ?? {};
    if (!negativeCents(amount_cents)) throw new RangeError('discount amount_cents must be a negative integer');
    super('discount', {amount_cents});
  }

  /** What the discount line item subtracts from the predicted cart budget: `amount_cents` (negative). */
  get quotedCents(): number {
    return this.amount_cents;
  }

  /** What the discount line item subtracts from the immediate due total: `amount_cents` (negative). */
  get dueNowCents(): number {
    return this.amount_cents;
  }

  /** @internal Converts the price to its proto `LineItemPrice`: the `discount` member. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    return {type: {case: 'discount', value: {amountCents: BigInt(this.amount_cents)}}};
  }
}

/** The price of one line item; `type` names how the merchant bills it. Every amount is integer cents. */
export type LineItemPrice = FixedPrice | VariablePrice | RecurringPrice | DiscountPrice;

/** CamelCase unit rate options accepted by `price.variable`. */
export type VariableRateOptions = {
  /** Machine-readable billing unit (e.g. `gpu_minute`, `token`, `request`), 1 to 64 non-blank characters. */
  unit: string;
  /** Price in positive integer cents per `perUnits` units (`>= 1`). */
  unitPriceCents: number;
  /** Number of units that `unitPriceCents` covers; defaults to 1 when absent (`>= 1`). */
  perUnits?: number;
};

/** Options accepted by `price.variable`. */
export type VariablePriceOptions = {
  /** Estimate of what the line item will bill in integer cents (`>= 0`); counts toward predicted budget and caps no charge. */
  quoteCents?: number;
  /** Optional structured unit rate (`unit`, `unitPriceCents`, optional `perUnits`) checked at charge admission. */
  rate?: VariableRateOptions | VariableUnitRate;
  /** Optional estimated unit quantity (positive decimal string or positive finite number) paired with `rate`. */
  estimatedUnits?: string | number;
};

/** Options accepted by `price.recurring`. */
export type RecurringPriceOptions = {
  /** Estimate of what the line item will bill over its expected term in integer cents (`>= 0`); defaults to one period. */
  quoteCents?: number;
};

/**
 * Concise camelCase builders for the four frozen line item price classes (`FixedPrice`, `VariablePrice`,
 * `RecurringPrice`, and `DiscountPrice`). Every method returns an instance of the corresponding price class.
 */
export const price = Object.freeze({
  /** Builds a frozen `FixedPrice` for `amountCents` (non-negative integer cents). */
  fixed(amountCents: number): FixedPrice {
    return new FixedPrice({amount_cents: amountCents});
  },
  /** Builds a frozen `VariablePrice` from `billingTerms` and optional camelCase quote, rate, and estimated units. */
  variable(billingTerms: string, options: VariablePriceOptions = {}): VariablePrice {
    const rate =
      options.rate === undefined
        ? undefined
        : 'unitPriceCents' in options.rate
          ? {
              unit: options.rate.unit,
              unit_price_cents: options.rate.unitPriceCents,
              ...(options.rate.perUnits !== undefined ? {per_units: options.rate.perUnits} : {}),
            }
          : options.rate;
    const estimatedUnits =
      typeof options.estimatedUnits === 'number'
        ? Number.isFinite(options.estimatedUnits)
          ? String(options.estimatedUnits)
          : 'invalid'
        : options.estimatedUnits;
    return new VariablePrice({
      billing_terms: billingTerms,
      ...(options.quoteCents !== undefined ? {quote_cents: options.quoteCents} : {}),
      ...(rate !== undefined ? {rate} : {}),
      ...(estimatedUnits !== undefined ? {estimated_units: estimatedUnits} : {}),
    });
  },
  /** Builds a frozen `RecurringPrice` for `amountCents` per `frequency` period and optional `quoteCents`. */
  recurring(amountCents: number, frequency: PeriodFrequency, options: RecurringPriceOptions = {}): RecurringPrice {
    return new RecurringPrice({
      amount_cents: amountCents,
      frequency,
      ...(options.quoteCents !== undefined ? {quote_cents: options.quoteCents} : {}),
    });
  },
  /**
   * Builds a frozen `DiscountPrice`. Accepts either positive cents off (for example `price.discount(200)` for -$2.00)
   * or a negative integer (`price.discount(-200)`), and throws `RangeError` for `0` or non-integers.
   */
  discount(amountCents: number): DiscountPrice {
    if (!Number.isSafeInteger(amountCents) || amountCents === 0) {
      throw new RangeError('discount amountCents must be a non-zero integer');
    }
    return new DiscountPrice({amount_cents: amountCents > 0 ? -amountCents : amountCents});
  },
});

/**
 * Immutable buyer-facing line item snapshot embedded inside AP2 `CartMandate.line_items` (a catalog product, service
 * fee, variable usage item, recurring plan, or discount; zero merchant-private `metadata`).
 */
export type LineItem = {
  id: string;
  version: number;
  title: string;
  description?: string;
  extensions?: JsonExtensions;
  quantity: number;
  price: LineItemPrice;
  /** Target line item `id` on the cart when this line item is a discount carrying a `DiscountPrice`. */
  applies_to_id?: string;
};

/** The JSON form of a line item price: the fields of one price class and its `type`. */
export type LineItemPriceJson =
  | ({type: 'fixed'} & ConstructorParameters<typeof FixedPrice>[0])
  | ({type: 'variable'} & ConstructorParameters<typeof VariablePrice>[0])
  | ({type: 'recurring'} & ConstructorParameters<typeof RecurringPrice>[0])
  | ({type: 'discount'} & ConstructorParameters<typeof DiscountPrice>[0]);

/** The JSON form of a line item: a `LineItem` whose price is plain JSON. */
export type LineItemJson = Omit<LineItem, 'price'> & {price: LineItemPriceJson | LineItemPrice};

/** Reads the JSON form of a line item price into its price class. Throws `RangeError` for an unknown `type` and for a field that its class refuses. */
export function lineItemPriceFromWire(w: LineItemPriceJson | LineItemPrice): LineItemPrice {
  switch (w.type) {
    case 'fixed':
      return new FixedPrice(w);
    case 'variable':
      return new VariablePrice(w);
    case 'recurring':
      return new RecurringPrice(w);
    case 'discount':
      return new DiscountPrice(w);
    default:
      throw new RangeError(`unknown price type "${String((w as {type?: unknown}).type)}"`);
  }
}

/** Reads the JSON form of a line item: the price becomes its price class, and discount target pairing is checked. */
export function lineItemFromWire(w: LineItemJson): LineItem {
  const price = lineItemPriceFromWire(w.price);
  if (price.type === 'discount') {
    const target = typeof w.applies_to_id === 'string' ? w.applies_to_id.trim() : '';
    if (!target) {
      throw new RangeError(`discount line item "${w.id}" requires a non-empty applies_to_id`);
    }
    if (target === w.id) {
      throw new RangeError(`discount line item "${w.id}" cannot apply to itself`);
    }
    return {...w, applies_to_id: target, price};
  }
  if (w.applies_to_id !== undefined) {
    throw new RangeError(`non-discount line item "${w.id}" must not set applies_to_id`);
  }
  return {...w, price};
}

/**
 * Protobuf conversion for a signed cart line item: a proto `LineItem` and the `LineItem` snapshot that a cart mandate
 * signs, with its price class.
 */
export const LINE_ITEM = {
  fromProto: (line: ProtoLineItem, field: string): LineItem => {
    const price = BasePrice.fromProto(line.price, `${field}.price`);
    const target = line.appliesToId?.trim();
    if (price.type === 'discount') {
      if (!target) throw new WireError(`${field}.applies_to_id is required for a discount line item`);
      if (target === line.id) throw new WireError(`${field}.applies_to_id cannot equal id`);
    } else if (line.appliesToId !== undefined) {
      throw new WireError(`${field}.applies_to_id is only allowed on a discount line item`);
    }
    return {
      id: line.id,
      version: line.version,
      title: line.title,
      ...(line.description !== undefined ? {description: line.description} : {}),
      ...(line.extensions ? {extensions: line.extensions} : {}),
      quantity: line.quantity,
      price,
      ...(target ? {applies_to_id: target} : {}),
    };
  },
  toProto: (line: LineItem): MessageInitShape<typeof LineItemSchema> => ({
    id: line.id,
    version: line.version,
    title: line.title,
    ...(line.description !== undefined ? {description: line.description} : {}),
    ...(line.extensions ? {extensions: jsonObject(line.extensions, 'extensions')} : {}),
    quantity: line.quantity,
    price: line.price.toProto(),
    ...(line.applies_to_id !== undefined ? {appliesToId: line.applies_to_id} : {}),
  }),
};
