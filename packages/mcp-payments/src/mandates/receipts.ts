/**
 * @file Receipt and attestation mandates (`PaymentReceiptMandate`, `OrderConfirmationMandate`,
 * `DeliveryAttestationMandate`), `ChargeReceipt`, `MandateGraph`, and their wire record conversions.
 */

import {createHash} from 'node:crypto';
import type {JsonObject, MessageInitShape} from '@bufbuild/protobuf';
import {jwtVerify, type JWTVerifyGetKey} from 'jose';
import type {ChargeUsage as ProtoChargeUsage, ChargeUsageSchema} from '@getonlane/mcp-payments-proto/common/v1';
import type {
  ChargeReceipt as ProtoChargeReceipt,
  ChargeReceiptSchema,
  MandateGraph as ProtoMandateGraph,
  MandateGraphSchema,
  MandateRecord as ProtoMandateRecord,
  MandateRecordSchema,
  OrderLineTotal as ProtoOrderLineTotal,
  OrderLineTotalSchema,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {discountCentsFor} from '../line-items/quote.js';
import {addDecimalQuantities, parsePositiveDecimal, type LineItem} from '../line-items/prices.js';
import {
  ALLOWED_SIG_ALGS,
  MAX_BILLING_UNIT_LENGTH,
  MAX_RECEIPT_METADATA_KEYS,
  type PaymentEnvironment,
  type PaymentReceiptStatusValue,
} from '../definitions.js';
import {decodeJwtPayload, type LaneCryptoKey} from '../lib/crypto.js';
import {instantFromUnixSeconds, isInstant, unixSecondsFromInstant, type Instant} from '../lib/instant.js';
import {stableJson} from '../lib/json.js';
import {WireError, centsFromProto, centsToProto, instantFromProto, instantToProto, jsonObject} from '../lib/proto.js';
import {
  AP2Mandate,
  type AP2MandateBaseInit,
  type MandateLink,
  type PersistedMandateRecord,
  type ReceiptMetadata,
  type ReceiptMetadataValue,
} from './mandate.js';

/** The `payment_status` claim of a payment receipt: the funds status that the processor reports. */
export type PaymentReceiptStatus = {
  status: PaymentReceiptStatusValue;
};

/** The `amount` claim of an AP2 payment receipt: integer minor units (cents) and ISO-4217 currency code. */
export type PaymentReceiptAmount = {
  /** Held, escrowed, or final settled amount in integer minor units (`>= 0`). */
  readonly value: number;
  /** ISO-4217 currency code (e.g. `USD`). */
  readonly currency: string;
};

/**
 * The processor-signed AP2 payment receipt (`typ` `ap2+payment-receipt+jwt`, `vct` `ap2.payment_receipt.1`). It names
 * the open payment mandate that it answers, the processor's payment id, the funds status, the optional held or settled
 * `amount`, and the cart hash and environment of the payment. `iat` and `exp` are Unix seconds. The constructor links
 * it `receipt_for` the payment mandate and, with a checkout id or order id, `settles` them. The processor signs it; the
 * merchant only verifies it.
 */
export class PaymentReceiptMandate extends AP2Mandate<'payment_receipt'> {
  override get kind(): 'payment_receipt' {
    return 'payment_receipt';
  }
  override get jwtType(): string {
    return 'ap2+payment-receipt+jwt';
  }
  override get vct(): 'ap2.payment_receipt.1' {
    return 'ap2.payment_receipt.1';
  }

  declare readonly iss: string;
  declare readonly aud: string | readonly string[];
  declare readonly jti?: string;
  declare readonly iat: number;
  declare readonly exp: number;

  /** The `jti` of the user-signed open payment mandate. */
  readonly payment_mandate_id: string;
  /** Processor's pre-auth hold, escrow hold, or settlement transaction ID. */
  readonly payment_id: string;
  /** Held, escrowed, or final settled amount in minor units (`{ value, currency }`), when reported by the processor. */
  declare readonly amount?: PaymentReceiptAmount;
  readonly payment_status: PaymentReceiptStatus;
  readonly payment_method_details: {
    rail?: string;
    environment: PaymentEnvironment;
    cart_hash: string;
    checkout_id?: string;
    order_id?: string;
    charges_hash?: string;
  };
  /** Persistent, zero-PII pairwise merchant-scoped buyer ID stamped by the AP2 processor. */
  declare readonly buyer_id?: string;

  constructor(
    init: AP2MandateBaseInit & {
      vct?: 'ap2.payment_receipt.1';
      iss: string;
      aud: string | readonly string[];
      jti?: string;
      iat: number;
      exp: number;
      payment_mandate_id: string;
      payment_id: string;
      amount?: PaymentReceiptAmount;
      payment_status: PaymentReceiptStatus;
      payment_method_details: {
        rail?: string;
        environment: PaymentEnvironment;
        cart_hash: string;
        checkout_id?: string;
        order_id?: string;
        charges_hash?: string;
      };
      buyer_id?: string;
    },
  ) {
    if (init.amount !== undefined) {
      if (
        typeof init.amount !== 'object' ||
        init.amount === null ||
        !Number.isSafeInteger(init.amount.value) ||
        init.amount.value < 0 ||
        typeof init.amount.currency !== 'string' ||
        init.amount.currency.trim() === ''
      ) {
        throw new RangeError('PaymentReceiptMandate amount requires non-negative integer value and non-empty currency');
      }
    }
    const checkoutId = init.checkoutId ?? init.payment_method_details.checkout_id;
    const autoLinks: MandateLink[] = [{rel: 'receipt_for', targetId: init.payment_mandate_id}];
    if (checkoutId) {
      autoLinks.push({
        rel: 'settles',
        targetId: checkoutId,
        targetHash: init.payment_method_details.cart_hash,
      });
    }
    if (init.payment_method_details.order_id) {
      autoLinks.push({
        rel: 'settles',
        targetId: `ord_mnd_${init.payment_method_details.order_id}`,
        ...(init.payment_method_details.charges_hash ? {targetHash: init.payment_method_details.charges_hash} : {}),
      });
    }
    super({
      ...init,
      ...(checkoutId ? {checkoutId} : {}),
      links: [...autoLinks, ...(init.links ?? [])],
    });
    this.payment_mandate_id = init.payment_mandate_id;
    this.payment_id = init.payment_id;
    if (init.amount !== undefined) {
      (this as {amount?: PaymentReceiptAmount}).amount = {value: init.amount.value, currency: init.amount.currency};
    }
    this.payment_status = init.payment_status;
    this.payment_method_details = init.payment_method_details;
    if (init.buyer_id !== undefined) (this as {buyer_id?: string}).buyer_id = init.buyer_id;
  }

  override get id(): string {
    return this.explicitId ?? this.jti ?? this.payment_id;
  }

  override get checkoutId(): string | undefined {
    return this.explicitCheckoutId ?? this.payment_method_details.checkout_id;
  }

  static from(
    input: PaymentReceiptMandate | ConstructorParameters<typeof PaymentReceiptMandate>[0],
  ): PaymentReceiptMandate {
    return input instanceof PaymentReceiptMandate ? input : new PaymentReceiptMandate(input);
  }

  /** Decodes a stored `PaymentReceiptMandate` compact JWS without a signature check. */
  static fromJws(jws: string): PaymentReceiptMandate {
    const raw = decodeJwtPayload<ConstructorParameters<typeof PaymentReceiptMandate>[0]>(jws);
    return new PaymentReceiptMandate({...raw, jws});
  }

  static async verifyJws(
    jws: string,
    verifyKey: LaneCryptoKey | JWTVerifyGetKey,
    options: {expectedAudience: string; expectedIssuer: string; now?: () => number},
  ): Promise<PaymentReceiptMandate> {
    const currentDate = options.now ? new Date(options.now() * 1000) : undefined;
    const {payload} = await jwtVerify(jws, verifyKey as LaneCryptoKey, {
      algorithms: [...ALLOWED_SIG_ALGS],
      typ: 'ap2+payment-receipt+jwt',
      audience: options.expectedAudience,
      issuer: options.expectedIssuer,
      requiredClaims: ['exp'],
      ...(currentDate ? {currentDate} : {}),
    });
    return new PaymentReceiptMandate({
      ...(payload as unknown as ConstructorParameters<typeof PaymentReceiptMandate>[0]),
      jws,
    });
  }
}

/**
 * Verifies the signature, the `typ`, the expiry, the `aud` and the `iss` of a payment receipt JWS, and answers the
 * `PaymentReceiptMandate`. A receipt with no `exp` is refused. `options.now` answers Unix seconds and replaces the
 * clock.
 */
export async function verifyPaymentReceiptJws(
  jws: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options: {expectedAudience: string; expectedIssuer: string; now?: () => number},
): Promise<PaymentReceiptMandate> {
  return PaymentReceiptMandate.verifyJws(jws, verifyKey, options);
}

/** Final settled summary for one billable line of the signed cart (or unattached budget-only charges) at close. */
export type OrderLineTotal = {
  /** A non-discount `id` from `CartMandate.line_items`; omitted for unattached budget-only checkout charges. */
  readonly line_item_id?: string;
  /** Gross billed amount before discounts, in integer cents (`>= 0`). */
  readonly gross_cents: number;
  /** Total negative discount cents applied to this line (`<= 0`; `0` when none). */
  readonly discount_cents: number;
  /** Final net billed amount (`gross_cents + discount_cents`, `>= 0`). */
  readonly amount_cents: number;
  /** Number of `ChargeReceipt`s recorded for this line (`0` for a fixed line settled implicitly at close). */
  readonly charge_count: number;
  /** Total decimal units billed across charges for this line when all charges shared one `unit`. */
  readonly total_units?: string;
  /** Billing unit for `total_units`, when present. */
  readonly unit?: string;
  /** `jti` values of the `ChargeReceipt`s for this line, in ledger order. */
  readonly charge_receipt_ids: readonly string[];
};

/** Canonical final settlement rollup carried on `OrderConfirmationMandate` and `CheckoutClosed`. */
export type OrderSettlementRollup = {
  readonly final_total_cents: number;
  readonly line_totals: readonly OrderLineTotal[];
  readonly charges_hash: string;
};

const isUnitName = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= MAX_BILLING_UNIT_LENGTH && v.trim() === v;

/** Computes the canonical `sha256:<64 hex>` digest over `final_total_cents` and `line_totals`. */
export function computeOrderChargesHash(input: {
  final_total_cents: number;
  line_totals: readonly OrderLineTotal[];
}): string {
  return `sha256:${createHash('sha256').update(stableJson({final_total_cents: input.final_total_cents, line_totals: input.line_totals})).digest('hex')}`;
}

/**
 * Validates the internal accounting consistency of an order settlement rollup (`final_total_cents`, `line_totals`, and
 * `charges_hash`). Answers an error message, or `null` when valid (including when all three fields are absent).
 */
export function validateOrderRollup(input: {
  final_total_cents?: number;
  line_totals?: readonly OrderLineTotal[];
  charges_hash?: string;
}): string | null {
  const present = [input.final_total_cents !== undefined, input.line_totals !== undefined, input.charges_hash !== undefined];
  if (present.every((p) => !p)) return null;
  if (!present.every((p) => p)) {
    return 'OrderConfirmationMandate final_total_cents, line_totals, and charges_hash must either all be present or all be absent';
  }
  const {final_total_cents, line_totals, charges_hash} = input as OrderSettlementRollup;
  if (!Number.isSafeInteger(final_total_cents) || final_total_cents < 0) {
    return 'OrderConfirmationMandate final_total_cents must be a non-negative integer';
  }
  if (!Array.isArray(line_totals)) {
    return 'OrderConfirmationMandate line_totals must be an array';
  }
  let sum = 0;
  for (const [i, line] of line_totals.entries()) {
    if (typeof line !== 'object' || line === null) return `line_totals[${i}] must be an object`;
    if (line.line_item_id !== undefined && (typeof line.line_item_id !== 'string' || line.line_item_id.trim() === '')) {
      return `line_totals[${i}].line_item_id must be a non-empty string when present`;
    }
    if (!Number.isSafeInteger(line.gross_cents) || line.gross_cents < 0) return `line_totals[${i}].gross_cents must be a non-negative integer`;
    if (!Number.isSafeInteger(line.discount_cents) || line.discount_cents > 0) return `line_totals[${i}].discount_cents must be zero or negative`;
    if (!Number.isSafeInteger(line.amount_cents) || line.amount_cents < 0) return `line_totals[${i}].amount_cents must be a non-negative integer`;
    if (line.gross_cents + line.discount_cents !== line.amount_cents) {
      return `line_totals[${i}].amount_cents (${line.amount_cents}) must equal gross_cents + discount_cents (${line.gross_cents + line.discount_cents})`;
    }
    if (!Array.isArray(line.charge_receipt_ids) || line.charge_receipt_ids.some((id: unknown) => typeof id !== 'string' || id.trim() === '')) {
      return `line_totals[${i}].charge_receipt_ids must be an array of non-empty strings`;
    }
    if (!Number.isSafeInteger(line.charge_count) || line.charge_count !== line.charge_receipt_ids.length) {
      return `line_totals[${i}].charge_count must equal charge_receipt_ids.length`;
    }
    if ((line.total_units !== undefined) !== (line.unit !== undefined)) {
      return `line_totals[${i}].total_units and unit must either both be present or both be absent`;
    }
    if (line.total_units !== undefined && !parsePositiveDecimal(line.total_units)) {
      return `line_totals[${i}].total_units must be a positive decimal string`;
    }
    if (line.unit !== undefined && !isUnitName(line.unit)) {
      return `line_totals[${i}].unit must be 1 to ${MAX_BILLING_UNIT_LENGTH} non-blank characters`;
    }
    sum += line.amount_cents;
  }
  if (sum !== final_total_cents) {
    return `OrderConfirmationMandate final_total_cents (${final_total_cents}) does not match sum of line_totals (${sum})`;
  }
  const expectedHash = computeOrderChargesHash({final_total_cents, line_totals});
  if (charges_hash !== expectedHash) {
    return 'OrderConfirmationMandate charges_hash does not match canonical line_totals';
  }
  return null;
}

/**
 * Computes the canonical final settlement rollup for `lineItems` and recorded `receipts`: one `OrderLineTotal` per
 * billable cart line (reconciling fixed lines, variable charges, discounts, and metered unit sums) or an unattached
 * entry for budget-only checkout charges, plus `final_total_cents` and `charges_hash`.
 */
export function computeOrderRollup(
  lineItems: readonly LineItem[],
  receipts: readonly ChargeReceipt[],
): OrderSettlementRollup {
  const byLine = new Map<string | undefined, ChargeReceipt[]>();
  for (const r of receipts) {
    const list = byLine.get(r.line_item_id) ?? [];
    list.push(r);
    byLine.set(r.line_item_id, list);
  }
  const lineTotals: OrderLineTotal[] = [];
  const accounted = new Set<string | undefined>();
  const rollupFromReceipts = (lineItemId: string | undefined, list: readonly ChargeReceipt[]): OrderLineTotal => {
    const amountCents = list.reduce((s, r) => s + r.amount_cents, 0);
    const discountCents = list.reduce((s, r) => s + (r.discount_cents ?? 0), 0);
    const grossCents = amountCents - discountCents;
    const allHaveUsage = list.length > 0 && list.every((r) => r.usage !== undefined);
    const units = allHaveUsage ? new Set(list.map((r) => r.usage!.unit)) : null;
    const sharedUnit = units && units.size === 1 ? [...units][0]! : undefined;
    const totalUnits = sharedUnit ? addDecimalQuantities(list.map((r) => r.usage!.quantity)) : undefined;
    return {
      ...(lineItemId !== undefined ? {line_item_id: lineItemId} : {}),
      gross_cents: grossCents,
      discount_cents: discountCents,
      amount_cents: amountCents,
      charge_count: list.length,
      ...(totalUnits !== undefined && sharedUnit !== undefined ? {total_units: totalUnits, unit: sharedUnit} : {}),
      charge_receipt_ids: list.map((r) => r.id),
    };
  };
  for (const line of lineItems) {
    accounted.add(line.id);
    if (line.price.type === 'discount') continue;
    const list = byLine.get(line.id) ?? [];
    if (line.price.type === 'variable' || (line.price.type === 'fixed' && list.length > 0)) {
      lineTotals.push(rollupFromReceipts(line.id, list));
    } else {
      const gross = line.price.dueNowCents;
      const discount = discountCentsFor(lineItems, line.id);
      const amount = Math.max(0, gross + discount);
      lineTotals.push({
        line_item_id: line.id,
        gross_cents: gross,
        discount_cents: amount - gross,
        amount_cents: amount,
        charge_count: 0,
        charge_receipt_ids: [],
      });
    }
  }
  for (const [lineItemId, list] of byLine) {
    if (!accounted.has(lineItemId)) {
      lineTotals.push(rollupFromReceipts(lineItemId, list));
    }
  }
  const final_total_cents = lineTotals.reduce((s, l) => s + l.amount_cents, 0);
  const charges_hash = computeOrderChargesHash({final_total_cents, line_totals: lineTotals});
  return {final_total_cents, line_totals: lineTotals, charges_hash};
}

/** Converts an `OrderLineTotal` to the proto `OrderLineTotal` init shape. */
export const orderLineTotalToProto = (line: OrderLineTotal): MessageInitShape<typeof OrderLineTotalSchema> => ({
  ...(line.line_item_id !== undefined ? {lineItemId: line.line_item_id} : {}),
  grossCents: centsToProto(line.gross_cents, 'line_total.gross_cents'),
  discountCents: centsToProto(line.discount_cents, 'line_total.discount_cents'),
  amountCents: centsToProto(line.amount_cents, 'line_total.amount_cents'),
  chargeCount: line.charge_count,
  ...(line.total_units !== undefined ? {totalUnits: line.total_units} : {}),
  ...(line.unit !== undefined ? {unit: line.unit} : {}),
  chargeReceiptIds: [...line.charge_receipt_ids],
});

/** Reads a proto `OrderLineTotal` into an `OrderLineTotal`. */
export const orderLineTotalFromProto = (line: ProtoOrderLineTotal, field = 'line_total'): OrderLineTotal => ({
  ...(line.lineItemId !== undefined ? {line_item_id: line.lineItemId} : {}),
  gross_cents: centsFromProto(line.grossCents, `${field}.gross_cents`),
  discount_cents: centsFromProto(line.discountCents, `${field}.discount_cents`),
  amount_cents: centsFromProto(line.amountCents, `${field}.amount_cents`),
  charge_count: line.chargeCount,
  ...(line.totalUnits !== undefined ? {total_units: line.totalUnits} : {}),
  ...(line.unit !== undefined ? {unit: line.unit} : {}),
  charge_receipt_ids: [...line.chargeReceiptIds],
});

/**
 * The merchant-signed AP2 order confirmation of one order (`typ` `ap2+order+jwt`, `vct` `ap2.order_confirmation.1`).
 * `iat` is Unix seconds, and the id is `ord_mnd_<order_id>`. The constructor links it `confirms` the checkout, the
 * payment mandate and the payment. When present, `final_total_cents`, `line_totals`, and `charges_hash` commit the
 * itemized final settlement rollup across fixed lines, variable charges, and discounts. The engine constructs it in
 * `closeCheckout`.
 */
export class OrderConfirmationMandate extends AP2Mandate<'order_confirmation'> {
  override get kind(): 'order_confirmation' {
    return 'order_confirmation';
  }
  override get jwtType(): string {
    return 'ap2+order+jwt';
  }
  override get vct(): 'ap2.order_confirmation.1' {
    return 'ap2.order_confirmation.1';
  }

  declare readonly iss: string;
  declare readonly iat: number;
  declare readonly jti?: string;

  readonly order_id: string;
  readonly checkout_id: string;
  readonly cart_hash: string;
  readonly payment_mandate_id: string;
  declare readonly payment_id?: string;
  /** The `sha256:` proof hash of the delivery, when the close delivers. */
  declare readonly proof_hash?: string;
  /** Additional flat merchant receipt metadata. */
  declare readonly metadata?: ReceiptMetadata;
  /** Final settled net total across all cart lines, in integer cents. */
  declare readonly final_total_cents?: number;
  /** Per-line settled rollup tying variable charges, fixed lines, and discounts to `CartMandate.products`. */
  declare readonly line_totals?: readonly OrderLineTotal[];
  /** Canonical `sha256:<64 hex>` digest over `final_total_cents` and `line_totals`. */
  declare readonly charges_hash?: string;

  constructor(
    init: AP2MandateBaseInit & {
      vct?: 'ap2.order_confirmation.1';
      iss: string;
      iat: number;
      jti?: string;
      order_id: string;
      checkout_id: string;
      cart_hash: string;
      payment_mandate_id: string;
      payment_id?: string;
      proof_hash?: string;
      metadata?: ReceiptMetadata;
      final_total_cents?: number;
      line_totals?: readonly OrderLineTotal[];
      charges_hash?: string;
    },
  ) {
    const rollupError = validateOrderRollup(init);
    if (rollupError) throw new RangeError(rollupError);
    const checkoutId = init.checkoutId ?? init.checkout_id;
    const autoLinks: MandateLink[] = [
      {rel: 'confirms', targetId: checkoutId, targetHash: init.cart_hash},
      {rel: 'confirms', targetId: init.payment_mandate_id},
      ...(init.payment_id ? [{rel: 'confirms' as const, targetId: init.payment_id}] : []),
    ];
    super({
      ...init,
      checkoutId,
      links: [...autoLinks, ...(init.links ?? [])],
    });
    this.order_id = init.order_id;
    this.checkout_id = init.checkout_id;
    this.cart_hash = init.cart_hash;
    this.payment_mandate_id = init.payment_mandate_id;
    if (init.payment_id) (this as {payment_id?: string}).payment_id = init.payment_id;
    if (init.proof_hash !== undefined) (this as {proof_hash?: string}).proof_hash = init.proof_hash;
    if (init.metadata !== undefined) (this as {metadata?: ReceiptMetadata}).metadata = init.metadata;
    if (init.final_total_cents !== undefined) (this as {final_total_cents?: number}).final_total_cents = init.final_total_cents;
    if (init.line_totals !== undefined) (this as {line_totals?: readonly OrderLineTotal[]}).line_totals = init.line_totals;
    if (init.charges_hash !== undefined) (this as {charges_hash?: string}).charges_hash = init.charges_hash;
  }

  override get id(): string {
    return this.explicitId ?? `ord_mnd_${this.order_id}`;
  }

  override get checkoutId(): string | undefined {
    return this.explicitCheckoutId ?? this.checkout_id;
  }

  static from(
    input: OrderConfirmationMandate | ConstructorParameters<typeof OrderConfirmationMandate>[0],
  ): OrderConfirmationMandate {
    return input instanceof OrderConfirmationMandate ? input : new OrderConfirmationMandate(input);
  }

  static fromJws(jws: string): OrderConfirmationMandate {
    const raw = decodeJwtPayload<ConstructorParameters<typeof OrderConfirmationMandate>[0]>(jws);
    return new OrderConfirmationMandate({...raw, jws});
  }

  static async verifyJws(
    jws: string,
    verifyKey: LaneCryptoKey | JWTVerifyGetKey,
    options?: {now?: () => number},
  ): Promise<OrderConfirmationMandate> {
    const currentDate = options?.now ? new Date(options.now() * 1000) : undefined;
    const {payload} = await jwtVerify(jws, verifyKey as LaneCryptoKey, {
      algorithms: [...ALLOWED_SIG_ALGS],
      typ: 'ap2+order+jwt',
      ...(currentDate ? {currentDate} : {}),
    });
    return new OrderConfirmationMandate({
      ...(payload as unknown as ConstructorParameters<typeof OrderConfirmationMandate>[0]),
      jws,
    });
  }
}

/**
 * Verifies the signature, the `typ` and the expiry of an order confirmation JWS, and answers the
 * `OrderConfirmationMandate`. `options.now` answers Unix seconds and replaces the clock.
 */
export async function verifyOrderConfirmationJws(
  jws: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options?: {now?: () => number},
): Promise<OrderConfirmationMandate> {
  return OrderConfirmationMandate.verifyJws(jws, verifyKey, options);
}

/**
 * The merchant-signed AP2 delivery attestation of one order (`typ` `ap2+delivery+jwt`, `vct`
 * `ap2.delivery_attestation.1`). It carries the `sha256:` proof hash of the order. `iat` is Unix seconds, and the id is
 * `del_mnd_<order_id>`. The constructor links it `attests_delivery_for` the order confirmation and the checkout. The
 * engine constructs it in `closeCheckout` with a delivery and in `updateCheckoutReceipt`.
 */
export class DeliveryAttestationMandate extends AP2Mandate<'delivery_attestation'> {
  override get kind(): 'delivery_attestation' {
    return 'delivery_attestation';
  }
  override get jwtType(): string {
    return 'ap2+delivery+jwt';
  }
  override get vct(): 'ap2.delivery_attestation.1' {
    return 'ap2.delivery_attestation.1';
  }

  declare readonly iss: string;
  declare readonly iat: number;
  declare readonly jti?: string;

  readonly order_id: string;
  readonly checkout_id: string;
  readonly cart_hash: string;
  /** The `sha256:` proof hash of the delivery. */
  readonly proof_hash: string;
  declare readonly metadata?: ReceiptMetadata;

  constructor(
    init: AP2MandateBaseInit & {
      vct?: 'ap2.delivery_attestation.1';
      iss: string;
      iat: number;
      jti?: string;
      order_id: string;
      checkout_id: string;
      cart_hash: string;
      proof_hash: string;
      metadata?: ReceiptMetadata;
    },
  ) {
    const checkoutId = init.checkoutId ?? init.checkout_id;
    const autoLinks: MandateLink[] = [
      {rel: 'attests_delivery_for', targetId: `ord_mnd_${init.order_id}`},
      {rel: 'attests_delivery_for', targetId: checkoutId, targetHash: init.cart_hash},
    ];
    super({
      ...init,
      checkoutId,
      links: [...autoLinks, ...(init.links ?? [])],
    });
    this.order_id = init.order_id;
    this.checkout_id = init.checkout_id;
    this.cart_hash = init.cart_hash;
    this.proof_hash = init.proof_hash;
    if (init.metadata !== undefined) (this as {metadata?: ReceiptMetadata}).metadata = init.metadata;
  }

  override get id(): string {
    return this.explicitId ?? `del_mnd_${this.order_id}`;
  }

  override get checkoutId(): string | undefined {
    return this.explicitCheckoutId ?? this.checkout_id;
  }

  static from(
    input: DeliveryAttestationMandate | ConstructorParameters<typeof DeliveryAttestationMandate>[0],
  ): DeliveryAttestationMandate {
    return input instanceof DeliveryAttestationMandate ? input : new DeliveryAttestationMandate(input);
  }

  static fromJws(jws: string): DeliveryAttestationMandate {
    const raw = decodeJwtPayload<ConstructorParameters<typeof DeliveryAttestationMandate>[0]>(jws);
    return new DeliveryAttestationMandate({...raw, jws});
  }

  static async verifyJws(
    jws: string,
    verifyKey: LaneCryptoKey | JWTVerifyGetKey,
    options?: {now?: () => number},
  ): Promise<DeliveryAttestationMandate> {
    const currentDate = options?.now ? new Date(options.now() * 1000) : undefined;
    const {payload} = await jwtVerify(jws, verifyKey as LaneCryptoKey, {
      algorithms: [...ALLOWED_SIG_ALGS],
      typ: 'ap2+delivery+jwt',
      ...(currentDate ? {currentDate} : {}),
    });
    return new DeliveryAttestationMandate({
      ...(payload as unknown as ConstructorParameters<typeof DeliveryAttestationMandate>[0]),
      jws,
    });
  }
}

/**
 * Verifies the signature, the `typ` and the expiry of a delivery attestation JWS, and answers the
 * `DeliveryAttestationMandate`. `options.now` answers Unix seconds and replaces the clock.
 */
export async function verifyDeliveryAttestationJws(
  jws: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options?: {now?: () => number},
): Promise<DeliveryAttestationMandate> {
  return DeliveryAttestationMandate.verifyJws(jws, verifyKey, options);
}

/** The JWS `typ` of a charge receipt. */
const CHARGE_RECEIPT_TYP = 'lane+charge-receipt+jwt';

/** Structured billed usage carried in wire form on a `ChargeReceipt` (`usage` claim). */
export type ChargeUsage = {
  /** Positive decimal quantity string (e.g. `"42"`, `"1.5"`, `"2500"`), canonicalized without trailing fractional zeros. */
  readonly quantity: string;
  /** Machine-readable billing unit (e.g. `"gpu_minute"`, `"token"`, `"request"`), 1 to 64 non-blank characters. */
  readonly unit: string;
  /** Optional inclusive start of the metered usage window (`Instant`). */
  readonly period_start?: Instant;
  /** Optional exclusive end of the metered usage window (`Instant`). */
  readonly period_end?: Instant;
};

/** SDK input shape for structured billed usage passed to `emitCharge` or `emitCharges`. */
export type ChargeUsageInput = {
  /** Positive decimal quantity string (e.g. `"42"`, `"1.5"`, `"2500"`). */
  readonly quantity: string;
  /** Machine-readable billing unit (e.g. `"gpu_minute"`, `"token"`, `"request"`). */
  readonly unit: string;
  /** Optional inclusive start of the metered usage window (`Instant`). */
  readonly periodStart?: Instant;
  /** Optional exclusive end of the metered usage window (`Instant`). */
  readonly periodEnd?: Instant;
};

function normalizeChargeUsage(raw: unknown, field = 'usage'): ChargeUsage {
  if (typeof raw !== 'object' || raw === null) {
    throw new TypeError(`${field} must be an object with quantity and unit`);
  }
  const u = raw as Record<string, unknown>;
  const parsedQty = parsePositiveDecimal(u.quantity);
  if (!parsedQty) throw new TypeError(`${field}.quantity must be a positive decimal string`);
  if (!isUnitName(u.unit)) throw new TypeError(`${field}.unit must be 1 to ${MAX_BILLING_UNIT_LENGTH} non-blank characters`);
  const periodStart = u.period_start;
  const periodEnd = u.period_end;
  if (periodStart !== undefined && !isInstant(periodStart)) throw new TypeError(`${field}.period_start must be an Instant`);
  if (periodEnd !== undefined && !isInstant(periodEnd)) throw new TypeError(`${field}.period_end must be an Instant`);
  if (periodStart !== undefined && periodEnd !== undefined && periodEnd < periodStart) {
    throw new TypeError(`${field}.period_end must not precede period_start`);
  }
  return {
    quantity: parsedQty.canonical,
    unit: u.unit,
    ...(periodStart !== undefined ? {period_start: periodStart} : {}),
    ...(periodEnd !== undefined ? {period_end: periodEnd} : {}),
  };
}

/** Explicit wire and protobuf conversions for `ChargeUsage`. */
export const CHARGE_USAGE = {
  fromInput: (input: ChargeUsageInput, field = 'usage'): ChargeUsage =>
    normalizeChargeUsage(
      {
        quantity: input.quantity,
        unit: input.unit,
        ...(input.periodStart !== undefined ? {period_start: input.periodStart} : {}),
        ...(input.periodEnd !== undefined ? {period_end: input.periodEnd} : {}),
      },
      field,
    ),
  fromProto: (u: ProtoChargeUsage, field = 'usage'): ChargeUsage => {
    const periodStart = u.periodStart ? instantFromProto(u.periodStart, `${field}.period_start`) : undefined;
    const periodEnd = u.periodEnd ? instantFromProto(u.periodEnd, `${field}.period_end`) : undefined;
    try {
      return normalizeChargeUsage(
        {
          quantity: u.quantity,
          unit: u.unit,
          ...(periodStart !== undefined ? {period_start: periodStart} : {}),
          ...(periodEnd !== undefined ? {period_end: periodEnd} : {}),
        },
        field,
      );
    } catch (err) {
      throw new WireError(err instanceof Error ? err.message : `${field} is invalid`);
    }
  },
  toProto: (u: ChargeUsage, field = 'usage'): MessageInitShape<typeof ChargeUsageSchema> => ({
    quantity: u.quantity,
    unit: u.unit,
    ...(u.period_start !== undefined ? {periodStart: instantToProto(u.period_start, `${field}.period_start`)} : {}),
    ...(u.period_end !== undefined ? {periodEnd: instantToProto(u.period_end, `${field}.period_end`)} : {}),
  }),
};

/**
 * The signed claims of a charge receipt: the merchant (`iss`), the receipt id (`jti`), the time in Unix seconds
 * (`iat`), the checkout, the payment mandate the charge attaches to, the optional line item id (omitted for
 * budget-only checkouts), the amount in integer cents, the idempotency key, optional structured `usage` and negative
 * `discount_cents`, an optional reason and the key of the charge it `follows`, and the optional evidence of the charge
 * (`proof_hash`) with the proof hashes it replaced (`prior_proof_hashes`).
 */
export type ChargeReceiptClaims = {
  iss: string;
  jti: string;
  iat: number;
  checkout_id: string;
  payment_mandate_id: string;
  line_item_id?: string;
  amount_cents: number;
  idempotency_key: string;
  reason?: string;
  follows?: string;
  usage?: ChargeUsage;
  discount_cents?: number;
  proof_hash?: string;
  prior_proof_hashes?: readonly string[];
};

const TEXT = ['iss', 'jti', 'checkout_id', 'payment_mandate_id', 'idempotency_key'] as const;
const PROOF_HASH = /^sha256:[0-9a-f]{64}$/;

function chargeReceiptClaims(raw: Record<string, unknown>): ChargeReceiptClaims {
  const refuse = (what: string): never => {
    throw new TypeError(`charge receipt ${what}`);
  };
  for (const k of TEXT) if (typeof raw[k] !== 'string' || raw[k].trim() === '') refuse(`needs a non-empty string ${k}`);
  if (raw.line_item_id !== undefined && (typeof raw.line_item_id !== 'string' || raw.line_item_id.trim() === '')) {
    refuse('line_item_id must be a non-empty string when present');
  }
  if (!Number.isSafeInteger(raw.iat)) refuse('needs iat in integer Unix seconds');
  if (!Number.isSafeInteger(raw.amount_cents) || (raw.amount_cents as number) < 0) refuse('needs amount_cents in integer cents of zero or more');
  for (const k of ['reason', 'follows'] as const) if (raw[k] !== undefined && typeof raw[k] !== 'string') refuse(`${k} must be a string`);
  const usage = raw.usage === undefined ? undefined : normalizeChargeUsage(raw.usage, 'charge receipt usage');
  if (raw.discount_cents !== undefined && (!Number.isSafeInteger(raw.discount_cents) || (raw.discount_cents as number) >= 0)) {
    refuse('discount_cents must be a negative integer');
  }
  if (raw.proof_hash !== undefined && (typeof raw.proof_hash !== 'string' || !PROOF_HASH.test(raw.proof_hash))) refuse('proof_hash must be sha256:<64 lowercase hex>');
  const prior = raw.prior_proof_hashes;
  if (prior !== undefined && (!Array.isArray(prior) || prior.length === 0 || prior.some((h) => typeof h !== 'string' || !PROOF_HASH.test(h)))) {
    refuse('prior_proof_hashes must be a non-empty list of sha256:<64 lowercase hex>');
  }
  if (prior !== undefined && raw.proof_hash === undefined) refuse('prior_proof_hashes needs a proof_hash');
  return pick({...(raw as ChargeReceiptClaims), ...(usage !== undefined ? {usage} : {})});
}

function pick(c: ChargeReceiptClaims): ChargeReceiptClaims {
  return {
    iss: c.iss,
    jti: c.jti,
    iat: c.iat,
    checkout_id: c.checkout_id,
    payment_mandate_id: c.payment_mandate_id,
    ...(c.line_item_id !== undefined ? {line_item_id: c.line_item_id} : {}),
    amount_cents: c.amount_cents,
    idempotency_key: c.idempotency_key,
    ...(c.reason !== undefined ? {reason: c.reason} : {}),
    ...(c.follows !== undefined ? {follows: c.follows} : {}),
    ...(c.usage !== undefined ? {usage: c.usage} : {}),
    ...(c.discount_cents !== undefined ? {discount_cents: c.discount_cents} : {}),
    ...(c.proof_hash !== undefined ? {proof_hash: c.proof_hash} : {}),
    ...(c.prior_proof_hashes !== undefined ? {prior_proof_hashes: [...c.prior_proof_hashes]} : {}),
  };
}

/**
 * The merchant-signed receipt of one charge (`typ` `lane+charge-receipt+jwt`). AP2 defines no billing event, so a
 * charge is not a mandate: it has no `vct` and no links, and Lane attaches it to the payment mandate that
 * `payment_mandate_id` names. It is not the processor-signed `PaymentReceiptMandate`, and not the receipt of the
 * order that `updateCheckoutReceipt` attests. The merchant's configured way to sign signs it; the merchant receives
 * it from `emitCharge` and from `mandateGraph`, and checks it with `verifyChargeReceiptJws`. The constructor throws
 * `TypeError` for claims of the wrong shape.
 */
export class ChargeReceipt {
  readonly iss: string;
  readonly jti: string;
  readonly iat: number;
  readonly checkout_id: string;
  /** The `jti` of the payment mandate the charge attaches to; the processor bills under its live replacement. */
  readonly payment_mandate_id: string;
  /** An `id` of a line item on the frozen cart; omitted for budget-only checkouts without line items. */
  declare readonly line_item_id?: string;
  readonly amount_cents: number;
  /** The merchant key the processor deduplicates the charge by. */
  readonly idempotency_key: string;
  declare readonly reason?: string;
  /** The idempotency key of the charge that comes before this one, when the merchant set it. */
  declare readonly follows?: string;
  /** Structured billed usage (`quantity`, `unit`, optional window), when present. */
  declare readonly usage?: ChargeUsage;
  /** Negative discount adjustment applied to this charge (`<= -1`), when a `DiscountProduct` reduced it. */
  declare readonly discount_cents?: number;
  /** The evidence of the charge, `sha256:<64 lowercase hex>`, when the merchant sent one. */
  declare readonly proof_hash?: string;
  /** The proof hashes that `updateChargeReceipt` replaced, oldest first. */
  declare readonly prior_proof_hashes?: readonly string[];
  /** The compact JWS, on a signed receipt. */
  readonly jws?: string;

  constructor(claims: ChargeReceiptClaims, jws?: string) {
    const c = chargeReceiptClaims(claims);
    this.iss = c.iss;
    this.jti = c.jti;
    this.iat = c.iat;
    this.checkout_id = c.checkout_id;
    this.payment_mandate_id = c.payment_mandate_id;
    if (c.line_item_id !== undefined) (this as {line_item_id?: string}).line_item_id = c.line_item_id;
    this.amount_cents = c.amount_cents;
    this.idempotency_key = c.idempotency_key;
    if (c.reason !== undefined) (this as {reason?: string}).reason = c.reason;
    if (c.follows !== undefined) (this as {follows?: string}).follows = c.follows;
    if (c.usage !== undefined) (this as {usage?: ChargeUsage}).usage = c.usage;
    if (c.discount_cents !== undefined) (this as {discount_cents?: number}).discount_cents = c.discount_cents;
    if (c.proof_hash !== undefined) (this as {proof_hash?: string}).proof_hash = c.proof_hash;
    if (c.prior_proof_hashes !== undefined) (this as {prior_proof_hashes?: readonly string[]}).prior_proof_hashes = Object.freeze(c.prior_proof_hashes);
    if (jws !== undefined) this.jws = jws;
  }

  /** The receipt id: `jti`. */
  get id(): string {
    return this.jti;
  }

  /** The JWS `typ`: `lane+charge-receipt+jwt`. */
  get jwtType(): string {
    return CHARGE_RECEIPT_TYP;
  }

  /** The signed claims. */
  toJwtClaims(): ChargeReceiptClaims {
    return pick(this);
  }

  /** @internal Converts the receipt to the proto `ChargeReceipt`; an unsigned receipt carries an empty `jws`. */
  toProto(): MessageInitShape<typeof ChargeReceiptSchema> {
    return {
      id: this.id,
      checkoutId: this.checkout_id,
      paymentMandateId: this.payment_mandate_id,
      idempotencyKey: this.idempotency_key,
      ...(this.line_item_id !== undefined ? {lineItemId: this.line_item_id} : {}),
      amountCents: BigInt(this.amount_cents),
      reason: this.reason,
      follows: this.follows,
      jws: this.jws ?? '',
      ...(this.usage !== undefined ? {usage: CHARGE_USAGE.toProto(this.usage)} : {}),
      ...(this.discount_cents !== undefined ? {discountCents: BigInt(this.discount_cents)} : {}),
      ...(this.proof_hash !== undefined ? {proofHash: this.proof_hash} : {}),
      ...(this.prior_proof_hashes !== undefined ? {priorProofHashes: [...this.prior_proof_hashes]} : {}),
    };
  }

  /** @internal Reads the receipt of a proto `ChargeReceipt` from its JWS, without a signature check; the JWS is the record. */
  static fromProto(r: ProtoChargeReceipt): ChargeReceipt {
    return ChargeReceipt.fromJws(r.jws);
  }

  /** Reads the receipt of a JWS that Lane already verified or stored, without a signature check. */
  static fromJws(jws: string): ChargeReceipt {
    return new ChargeReceipt(decodeJwtPayload<ChargeReceiptClaims>(jws), jws);
  }
}

/**
 * Verifies the signature and the `typ` of a charge receipt JWS, checks the shape of its claims, and answers the
 * `ChargeReceipt`. `options.now` answers Unix seconds and replaces the clock. Throws when the signature or the `typ`
 * does not verify, and `TypeError` for claims of the wrong shape.
 */
export async function verifyChargeReceiptJws(
  jws: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options?: {now?: () => number},
): Promise<ChargeReceipt> {
  const currentDate = options?.now ? new Date(options.now() * 1000) : undefined;
  const {payload} = await jwtVerify(jws, verifyKey as LaneCryptoKey, {
    algorithms: [...ALLOWED_SIG_ALGS],
    typ: CHARGE_RECEIPT_TYP,
    ...(currentDate ? {currentDate} : {}),
  });
  return new ChargeReceipt(payload as unknown as ChargeReceiptClaims, jws);
}

/**
 * The mandates connected to a root mandate or a checkout, with every link of each one, in the arrival order of the
 * store, and the charge receipts of the checkout. No charge is a mandate, a node or a link: each receipt names the
 * payment mandate it attaches to in `payment_mandate_id`.
 */
export type MandateGraph = {
  rootId: string;
  mandates: readonly PersistedMandateRecord[];
  links: readonly (MandateLink & {sourceId: string})[];
  /**
   * The signed charge receipts of the checkout in Lane's order: the order in which the store received them, with
   * each charge directly after the chain of the charge it `follows`. Empty for a checkout with no charge.
   */
  chargeReceipts: readonly ChargeReceipt[];
};

/**
 * Answers flat merchant metadata as `ReceiptMetadata`. Throws `WireError` for more than `MAX_RECEIPT_METADATA_KEYS`
 * (50) keys and for a value that is not a string, a number or a boolean.
 */
export function flatMetadata(m: JsonObject, field: string): ReceiptMetadata {
  const entries = Object.entries(m);
  if (entries.length > MAX_RECEIPT_METADATA_KEYS) throw new WireError(`${field} has ${entries.length} keys; the most is ${MAX_RECEIPT_METADATA_KEYS}`);
  for (const [key, value] of entries) {
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new WireError(`${field}["${key}"] must be a string, a number or a boolean`);
  }
  return m as Record<string, ReceiptMetadataValue>;
}

/** Converts a stored mandate record to the proto `MandateRecord` init shape. */
export const recordFields = (r: PersistedMandateRecord): MessageInitShape<typeof MandateRecordSchema> => ({
  id: r.id,
  kind: r.kind,
  ...(r.checkoutId !== undefined ? {checkoutId: r.checkoutId} : {}),
  ...(r.jws !== undefined ? {jws: r.jws} : {}),
  ...(r.claims !== undefined ? {claims: jsonObject(r.claims, 'claims')} : {}),
  links: r.links.map((l) => ({
    rel: l.rel,
    targetId: l.targetId,
    ...(l.targetHash !== undefined ? {targetHash: l.targetHash} : {}),
  })),
  createdAt: instantToProto(instantFromUnixSeconds(r.createdAt), 'created_at'),
});

/** Reads a proto `MandateRecord` into a `PersistedMandateRecord`. */
export const recordOf = (r: ProtoMandateRecord, field = 'mandate'): PersistedMandateRecord => ({
  id: r.id,
  kind: r.kind,
  ...(r.checkoutId !== undefined ? {checkoutId: r.checkoutId} : {}),
  ...(r.jws !== undefined ? {jws: r.jws} : {}),
  ...(r.claims !== undefined ? {claims: r.claims} : {}),
  links: r.links.map((l) => ({
    rel: l.rel,
    targetId: l.targetId,
    ...(l.targetHash !== undefined ? {targetHash: l.targetHash} : {}),
  })),
  createdAt: unixSecondsFromInstant(instantFromProto(r.createdAt, `${field}.created_at`)),
});

/** Converts a `MandateGraph` to the proto `MandateGraph` init shape. */
export const graphFields = (g: MandateGraph): MessageInitShape<typeof MandateGraphSchema> => ({
  rootId: g.rootId,
  mandates: g.mandates.map(recordFields),
  links: g.links.map((l) => ({
    sourceId: l.sourceId,
    rel: l.rel,
    targetId: l.targetId,
    ...(l.targetHash !== undefined ? {targetHash: l.targetHash} : {}),
  })),
  chargeReceipts: g.chargeReceipts.map((r) => r.toProto()),
});

/** Reads a proto `MandateGraph` into a `MandateGraph`. */
export const graphOf = (g: ProtoMandateGraph): MandateGraph => ({
  rootId: g.rootId,
  mandates: g.mandates.map((m, i) => recordOf(m, `mandates[${i}]`)),
  links: g.links.map((l) => ({
    sourceId: l.sourceId,
    rel: l.rel,
    targetId: l.targetId,
    ...(l.targetHash !== undefined ? {targetHash: l.targetHash} : {}),
  })),
  chargeReceipts: g.chargeReceipts.map((r) => ChargeReceipt.fromProto(r)),
});
