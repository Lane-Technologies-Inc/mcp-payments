/**
 * @file The line item prices and the line item snapshot that a cart mandate signs, with their JSON and protobuf
 * conversions.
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

/** The signed rate of a metered line item, such as 20 cents per `gpu_minute` or 2 cents per 1000 `token`. */
export type VariableUnitRate = {
  /** The billing unit, such as `gpu_minute` or `token`: 1 to 64 characters with no space at either end. */
  readonly unit: string;
  /** The price of `per_units` units in cents, at least 1. */
  readonly unit_price_cents: number;
  /** The number of units that `unit_price_cents` covers, at least 1. Defaults to 1. */
  readonly per_units?: number;
  /**
   * The estimated units of the line, a positive decimal string such as `"2.5"`. Without `expected_cents`, they count
   * `round(estimated_units * unit_price_cents / per_units)` toward the expected total.
   */
  readonly estimated_units?: string;
};

/** The cap of a variable line item. */
export type OpenAmount = {
  /** The most one charge bills before discounts, in positive integer cents. */
  readonly max_cents_per_charge: number;
};

/** A positive decimal quantity, exactly `digits / 10^scale`, and its canonical text. */
type ParsedDecimalQuantity = {
  readonly digits: bigint;
  readonly scale: number;
  readonly canonical: string;
};

/**
 * Parses a positive decimal string with at most 9 fractional digits. `canonical` drops trailing fractional zeros.
 * Answers `null` for an invalid or zero value.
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

function formatDecimal(digits: bigint, scale: number): string {
  if (scale === 0) return digits.toString();
  const raw = digits.toString().padStart(scale + 1, '0');
  const intPart = raw.slice(0, raw.length - scale);
  const fracPart = raw.slice(raw.length - scale).replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/** Adds positive decimal strings exactly, with no floating-point error. */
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

/** The gross cents of a quantity at a rate. `defaultCents` rounds half up, and is at least 1. */
type RatedChargeBounds = {
  readonly floorCents: number;
  readonly ceilCents: number;
  readonly defaultCents: number;
};

/**
 * Answers the exact gross cents of `quantity` units at `rate`. Throws `RangeError` for a quantity that is not a
 * positive decimal string, and for a result over `Number.MAX_SAFE_INTEGER`.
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

function normalizeUnitRate(rate: VariableUnitRate): VariableUnitRate {
  if (typeof rate !== 'object' || rate === null) {
    throw new RangeError('variable rate must be an object with unit and positive integer unit_price_cents');
  }
  const {unit, unit_price_cents, per_units, estimated_units} = rate;
  if (!unitText(unit) || !cents(unit_price_cents, 1) || (per_units !== undefined && !cents(per_units, 1))) {
    throw new RangeError(
      `variable rate needs unit of 1 to ${MAX_BILLING_UNIT_LENGTH} non-blank characters, positive integer unit_price_cents, and optional positive integer per_units`,
    );
  }
  const base = {unit, unit_price_cents, ...(per_units !== undefined ? {per_units} : {})};
  if (estimated_units === undefined) return Object.freeze(base);
  const parsed = parsePositiveDecimal(estimated_units);
  if (!parsed) throw new RangeError('variable rate estimated_units must be a positive decimal string (up to 9 fractional digits)');
  computeRatedChargeBounds(parsed.canonical, base);
  return Object.freeze({...base, estimated_units: parsed.canonical});
}

function normalizeOpenAmount(open: OpenAmount): OpenAmount {
  if (typeof open !== 'object' || open === null || !cents(open.max_cents_per_charge, 1)) {
    throw new RangeError('variable open needs max_cents_per_charge in positive integer cents');
  }
  return Object.freeze({max_cents_per_charge: open.max_cents_per_charge});
}

function unitRateFromProto(rate: ProtoUnitRate, field: string): VariableUnitRate {
  return {
    unit: rate.unit,
    unit_price_cents: centsFromProto(rate.unitPriceCents, `${field}.unit_price_cents`),
    ...(rate.perUnits !== undefined ? {per_units: centsFromProto(rate.perUnits, `${field}.per_units`)} : {}),
    ...(rate.estimatedUnits !== undefined ? {estimated_units: rate.estimatedUnits} : {}),
  };
}

/**
 * The base class of the four line item prices. Its constructor sets `type` and then the wire fields as own properties,
 * in the order given, and freezes the instance. A subclass checks its fields first, and throws `RangeError` for a bad
 * one.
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

  /** What the line item counts toward the expected total, in integer cents. */
  abstract get expectedCents(): number;

  /** What the line item is due now, in integer cents. */
  abstract get dueNowCents(): number;

  /** @internal Converts the price to its proto `LineItemPrice`. */
  abstract toProto(): MessageInitShape<typeof LineItemPriceSchema>;

  /**
   * @internal Builds the price class of a proto `LineItemPrice`. Throws `WireError` for a price with no member, for
   * unsafe cents and for an unknown frequency, and `RangeError` for a price that its class refuses.
   */
  static fromProto(price: ProtoLineItemPrice | undefined, field = 'price'): LineItemPrice {
    const expected = (q: bigint | undefined) => (q === undefined ? {} : {expected_cents: centsFromProto(q, `${field}.expected_cents`)});
    switch (price?.type.case) {
      case 'fixed':
        return new FixedPrice({amount_cents: centsFromProto(price.type.value.amountCents, `${field}.amount_cents`)});
      case 'variable': {
        const v = price.type.value;
        const kind =
          v.kind.case === 'rate'
            ? {rate: unitRateFromProto(v.kind.value, `${field}.rate`)}
            : v.kind.case === 'open'
              ? {open: {max_cents_per_charge: centsFromProto(v.kind.value.maxCentsPerCharge, `${field}.open.max_cents_per_charge`)}}
              : {};
        return new VariablePrice({billing_terms: v.billingTerms, ...expected(v.expectedCents), ...kind} as VariablePriceFields);
      }
      case 'recurring': {
        const r = price.type.value;
        return new RecurringPrice({
          amount_cents: centsFromProto(r.amountCents, `${field}.amount_cents`),
          frequency: recurrenceFrequencyCodec.fromProto(r.frequency, `${field}.frequency`),
          ...expected(r.expectedCents),
        });
      }
      case 'discount':
        return new DiscountPrice({amount_cents: centsFromProto(price.type.value.amountCents, `${field}.amount_cents`)});
      default:
        throw new WireError(`${field} needs exactly one of fixed, variable, recurring and discount`);
    }
  }
}

const quoteToProto = (q: number | undefined) => (q === undefined ? {} : {expectedCents: BigInt(q)});

/** The price of a line item with one known amount. The constructor throws `RangeError` unless it is zero or more integer cents. */
export class FixedPrice extends BasePrice<'fixed'> {
  /** The amount for the whole `quantity`, not a unit price. A charge bills exactly this amount, less any discount on the line. */
  declare readonly amount_cents: number;

  constructor(fields: {amount_cents: number}) {
    const {amount_cents} = fields ?? {};
    if (!cents(amount_cents, 0)) throw new RangeError('fixed amount_cents must be a non-negative integer');
    super('fixed', {amount_cents});
  }

  get expectedCents(): number {
    return this.amount_cents;
  }

  get dueNowCents(): number {
    return this.amount_cents;
  }

  /** @internal Converts the price to its proto `LineItemPrice`. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    return {type: {case: 'fixed', value: {amountCents: BigInt(this.amount_cents)}}};
  }
}

/** The fields of a `VariablePrice`. A metered price has a `rate`, and a variable price an `open` amount. */
type VariablePriceFields = {billing_terms: string; expected_cents?: number} & (
  | {rate: VariableUnitRate; open?: never}
  | {open: OpenAmount; rate?: never}
);

/**
 * The price of a line item whose amount the merchant learns only when it bills. A metered line (`rate`) bills a signed
 * rate times the units of each charge. A variable line (`open`) bills an open amount up to a cap per charge. The
 * constructor throws `RangeError` for invalid `billing_terms`, `expected_cents`, `rate` or `open`, and unless exactly
 * one of `rate` and `open` is set.
 */
export class VariablePrice extends BasePrice<'variable'> {
  /**
   * Text that the wallet shows the buyer, for example "$0.20 per GPU minute, billed as used". It has 1 to 280
   * characters and is not blank.
   */
  declare readonly billing_terms: string;
  /** The merchant's estimate of what the line will bill. It counts toward the expected total and caps no charge. */
  declare readonly expected_cents?: number;
  /** The signed rate of a metered line item. */
  declare readonly rate?: VariableUnitRate;
  /** The cap per charge of a variable line item. */
  declare readonly open?: OpenAmount;

  constructor(fields: VariablePriceFields) {
    const {billing_terms, expected_cents, rate, open} = (fields ?? {}) as Partial<VariablePriceFields> & {rate?: VariableUnitRate; open?: OpenAmount};
    if (!terms(billing_terms) || !optionalCents(expected_cents)) {
      throw new RangeError(
        `variable needs billing_terms of 1 to ${MAX_BILLING_TERMS_LENGTH} characters and a expected_cents of zero or more integer cents`,
      );
    }
    if ((rate === undefined) === (open === undefined)) {
      throw new RangeError('variable needs exactly one of rate (metered) and open (a cap per charge)');
    }
    super('variable', {
      billing_terms,
      ...(expected_cents === undefined ? {} : {expected_cents}),
      ...(rate !== undefined ? {rate: normalizeUnitRate(rate)} : {open: normalizeOpenAmount(open!)}),
    });
  }

  /**
   * What the line item counts toward the expected total: `expected_cents`, else the rated amount of
   * `rate.estimated_units`, else 0.
   */
  get expectedCents(): number {
    if (this.expected_cents !== undefined) return this.expected_cents;
    if (this.rate?.estimated_units !== undefined) return computeRatedChargeBounds(this.rate.estimated_units, this.rate).defaultCents;
    return 0;
  }

  /** 0, because the merchant learns the amount only when it bills. */
  get dueNowCents(): number {
    return 0;
  }

  /** @internal Converts the price to its proto `LineItemPrice`. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    const kind = this.rate
      ? {
          case: 'rate' as const,
          value: {
            unit: this.rate.unit,
            unitPriceCents: BigInt(this.rate.unit_price_cents),
            ...(this.rate.per_units !== undefined ? {perUnits: BigInt(this.rate.per_units)} : {}),
            ...(this.rate.estimated_units !== undefined ? {estimatedUnits: this.rate.estimated_units} : {}),
          },
        }
      : {case: 'open' as const, value: {maxCentsPerCharge: BigInt(this.open!.max_cents_per_charge)}};
    return {type: {case: 'variable', value: {billingTerms: this.billing_terms, ...quoteToProto(this.expected_cents), kind}}};
  }
}

/** A `VariablePrice` that bills a signed rate times the units of each charge. `price.metered` builds it. */
export type MeteredPrice = VariablePrice & {readonly rate: VariableUnitRate; readonly open?: undefined};

/** A `VariablePrice` that bills an open amount up to a cap per charge. `price.variable` builds it. */
export type OpenPrice = VariablePrice & {readonly open: OpenAmount; readonly rate?: undefined};

/**
 * The price of a line item that the processor bills each period through a subscription. The constructor throws
 * `RangeError` unless `amount_cents` is a positive integer, `expected_cents` is absent or an integer of at least 0, and
 * `frequency` is not `ON_DEMAND`.
 */
export class RecurringPrice extends BasePrice<'recurring'> {
  /** The amount of one period for the whole `quantity`, not a unit price. */
  declare readonly amount_cents: number;
  /** How often the line item bills one period. */
  declare readonly frequency: PeriodFrequency;
  /**
   * The merchant's estimate of what the line item will bill over its expected term. It counts toward the expected total
   * and limits no period. Defaults to one period.
   */
  declare readonly expected_cents?: number;

  constructor(fields: {amount_cents: number; frequency: PeriodFrequency; expected_cents?: number}) {
    const {amount_cents, frequency, expected_cents} = fields ?? {};
    if (!cents(amount_cents, 1) || !period(frequency) || !optionalCents(expected_cents)) {
      throw new RangeError(
        'recurring needs a positive integer amount_cents, a frequency other than ON_DEMAND, and a expected_cents of zero or more integer cents',
      );
    }
    super('recurring', {amount_cents, frequency, ...(expected_cents === undefined ? {} : {expected_cents})});
  }

  /** What the line item counts toward the expected total: `expected_cents`, else one period. */
  get expectedCents(): number {
    return this.expected_cents ?? this.amount_cents;
  }

  /** The first period. */
  get dueNowCents(): number {
    return this.amount_cents;
  }

  /** @internal Converts the price to its proto `LineItemPrice`. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    const value = {amountCents: BigInt(this.amount_cents), frequency: recurrenceFrequencyCodec.toProto(this.frequency), ...quoteToProto(this.expected_cents)};
    return {type: {case: 'recurring', value}};
  }
}

/**
 * The negative price of a discount. Only a `DiscountLineItem` takes it. The constructor throws `RangeError` for an
 * amount that is not an integer of cents below 0.
 */
export class DiscountPrice extends BasePrice<'discount'> {
  /** The negative amount for the whole `quantity`, not a unit price. */
  declare readonly amount_cents: number;

  constructor(fields: {amount_cents: number}) {
    const {amount_cents} = fields ?? {};
    if (!negativeCents(amount_cents)) throw new RangeError('discount amount_cents must be a negative integer');
    super('discount', {amount_cents});
  }

  get expectedCents(): number {
    return this.amount_cents;
  }

  get dueNowCents(): number {
    return this.amount_cents;
  }

  /** @internal Converts the price to its proto `LineItemPrice`. */
  toProto(): MessageInitShape<typeof LineItemPriceSchema> {
    return {type: {case: 'discount', value: {amountCents: BigInt(this.amount_cents)}}};
  }
}

/** The price of one line item. `type` names how the merchant bills it, and every amount is integer cents. */
export type LineItemPrice = FixedPrice | VariablePrice | RecurringPrice | DiscountPrice;

/** Reads a line price as a merchant passes it. Integer cents become a fixed price. */
export const priceOf = (p: number | LineItemPrice): LineItemPrice => (typeof p === 'number' ? new FixedPrice({amount_cents: p}) : p);

/** The options of `price.metered`. */
export type MeteredPriceOptions = {
  /** The billing unit, such as `gpu_minute` or `token`: 1 to 64 characters with no space at either end. */
  unit: string;
  /** The price of `perUnits` units in cents, at least 1. */
  unitPriceCents: number;
  /** The number of units that `unitPriceCents` covers, at least 1. Defaults to 1. */
  perUnits?: number;
  /** The estimate of the units that the line will bill, a positive decimal string or a positive finite number. */
  estimatedUnits?: string | number;
  /** The estimated bill in integer cents (`>= 0`). It counts toward the expected total and caps no charge. */
  expectedCents?: number;
};

/** The options of `price.variable`. */
export type VariablePriceOptions = {
  /** The most one charge bills before discounts, in positive integer cents. */
  maxCentsPerCharge: number;
  /** The estimated bill in integer cents (`>= 0`). It counts toward the expected total. */
  expectedCents?: number;
};

/** The options of `price.recurring`. */
export type RecurringPriceOptions = {
  /** Estimate of what the line item will bill over its expected term in integer cents (`>= 0`); defaults to one period. */
  expectedCents?: number;
};

/**
 * The builders of the line item prices. Each answers the price of the whole line, so `quantity` does not multiply it.
 * Plain integer cents, as in `price: 500`, are the same as `price.fixed(500)`.
 */
export const price = Object.freeze({
  /** Builds a `FixedPrice` of zero or more cents. */
  fixed(amountCents: number): FixedPrice {
    return new FixedPrice({amount_cents: amountCents});
  },
  /**
   * Builds a metered price of `unitPriceCents` per `perUnits` units of `unit`. A charge reports units, and the
   * processor computes its amount from this rate. A fee per call is a metered price with the unit `call`.
   */
  metered(billingTerms: string, options: MeteredPriceOptions): MeteredPrice {
    const o = options ?? ({} as MeteredPriceOptions);
    const estimatedUnits =
      typeof o.estimatedUnits === 'number' ? (Number.isFinite(o.estimatedUnits) ? String(o.estimatedUnits) : 'invalid') : o.estimatedUnits;
    return new VariablePrice({
      billing_terms: billingTerms,
      ...(o.expectedCents !== undefined ? {expected_cents: o.expectedCents} : {}),
      rate: {
        unit: o.unit,
        unit_price_cents: o.unitPriceCents,
        ...(o.perUnits !== undefined ? {per_units: o.perUnits} : {}),
        ...(estimatedUnits !== undefined ? {estimated_units: estimatedUnits} : {}),
      },
    }) as MeteredPrice;
  },
  /** Builds a variable price. Each charge bills an open amount of at most `maxCentsPerCharge`. */
  variable(billingTerms: string, options: VariablePriceOptions): OpenPrice {
    const o = options ?? ({} as VariablePriceOptions);
    return new VariablePrice({
      billing_terms: billingTerms,
      ...(o.expectedCents !== undefined ? {expected_cents: o.expectedCents} : {}),
      open: {max_cents_per_charge: o.maxCentsPerCharge},
    }) as OpenPrice;
  },
  /** Builds a `RecurringPrice` of `amountCents` per `frequency` period. */
  recurring(amountCents: number, frequency: PeriodFrequency, options: RecurringPriceOptions = {}): RecurringPrice {
    return new RecurringPrice({
      amount_cents: amountCents,
      frequency,
      ...(options.expectedCents !== undefined ? {expected_cents: options.expectedCents} : {}),
    });
  },
  /**
   * Builds a `DiscountPrice`. `price.discount(200)` and `price.discount(-200)` both take $2.00 off. Throws `RangeError`
   * for 0 and for a number that is not an integer.
   */
  discount(amountCents: number): DiscountPrice {
    if (!Number.isSafeInteger(amountCents) || amountCents === 0) {
      throw new RangeError('discount amountCents must be a non-zero integer');
    }
    return new DiscountPrice({amount_cents: amountCents > 0 ? -amountCents : amountCents});
  },
});

/**
 * One buyer-facing line item as the cart mandate signs it in `CartMandate.line_items`. It carries no merchant-private
 * `metadata`.
 */
export type LineItem = {
  id: string;
  version: number;
  title: string;
  description?: string;
  extensions?: JsonExtensions;
  /** The quantity that the buyer sees. It does not multiply `price`. */
  quantity: number;
  /** The price of the whole line, not a unit price. */
  price: LineItemPrice;
  /** The `id` of the line item that this discount applies to. Only a line with a `DiscountPrice` has it. */
  applies_to_id?: string;
};

/** The JSON form of a line item price. */
type LineItemPriceJson =
  | ({type: 'fixed'} & ConstructorParameters<typeof FixedPrice>[0])
  | ({type: 'variable'} & VariablePriceFields)
  | ({type: 'recurring'} & ConstructorParameters<typeof RecurringPrice>[0])
  | ({type: 'discount'} & ConstructorParameters<typeof DiscountPrice>[0]);

/** The JSON form of a line item, whose price may be plain JSON. */
type LineItemJson = Omit<LineItem, 'price'> & {price: LineItemPriceJson | LineItemPrice};

/** Reads the JSON form of a line item price into its price class. Throws `RangeError` for an unknown `type` and for a field that its class refuses. */
export function lineItemPriceFromWire(w: LineItemPriceJson | LineItemPrice): LineItemPrice {
  switch (w.type) {
    case 'fixed':
      return new FixedPrice(w);
    case 'variable':
      return new VariablePrice(w as VariablePriceFields);
    case 'recurring':
      return new RecurringPrice(w);
    case 'discount':
      return new DiscountPrice(w);
    default:
      throw new RangeError(`unknown price type "${String((w as {type?: unknown}).type)}"`);
  }
}

/** Reads the JSON form of a line item. Throws `RangeError` for a discount without the `applies_to_id` of another line, and for any other line with one. */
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

/** The conversions between a proto `LineItem` and the `LineItem` that a cart mandate signs. */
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
