/**
 * @file The receipts, confirmations and attestations of a checkout, the charge receipt, and the graph that connects
 * mandates, with their protobuf conversions.
 */

import {sha256Hex} from '../lib/web-crypto.js';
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
import {WireError, centsFromProto, instantFromProto, instantToProto, jsonObject} from '../lib/proto.js';
import {
  AP2Mandate,
  type AP2MandateBaseInit,
  type MandateLink,
  type PersistedMandateRecord,
  type ReceiptMetadata,
  type ReceiptMetadataValue,
} from './mandate.js';

/** The `payment_status` claim of a payment receipt, the funds status that the processor reports. */
type PaymentReceiptStatus = {
  status: PaymentReceiptStatusValue;
};

/** The `amount` claim of an AP2 payment receipt. */
export type PaymentReceiptAmount = {
  /** The held, escrowed or settled amount in integer minor units, such as cents, zero or more. */
  readonly value: number;
  /** The ISO 4217 currency code, such as `USD`. */
  readonly currency: string;
};

/**
 * The processor-signed AP2 payment receipt, which the merchant only verifies. `iat` and `exp` are Unix seconds. The
 * constructor links it `receipt_for` the payment mandate, and `settles` the checkout and the order that it names.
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
  /** The processor's id of the hold, the escrow or the settlement. */
  readonly payment_id: string;
  /** The held, escrowed or settled amount, when the processor reports it. */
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
  /** The persistent, pairwise, merchant-scoped buyer id that the processor stamps. It holds no PII. */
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

  /** Decodes a stored payment receipt JWS without a signature check. */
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

/** The settled total of one billable line of the signed cart at close, or of the charges of a budget-only checkout. */
export type OrderLineTotal = {
  /** The id of a non-discount line of `CartMandate.line_items`. Absent for the charges of a budget-only checkout. */
  readonly line_item_id?: string;
  /** The amount before discounts, in integer cents, zero or more. */
  readonly gross_cents: number;
  /** The discount on the line, zero or negative. */
  readonly discount_cents: number;
  /** The net amount, `gross_cents + discount_cents`, zero or more. */
  readonly amount_cents: number;
  /** The number of charge receipts of the line. It is 0 for a line that close settles without a charge. */
  readonly charge_count: number;
  /** The total units of the charges, when every charge has usage in the same `unit`. */
  readonly total_units?: string;
  /** The unit of `total_units`. */
  readonly unit?: string;
  /** The `jti` of each charge receipt of the line, in ledger order. */
  readonly charge_receipt_ids: readonly string[];
};

/** The final settlement that an `OrderConfirmationMandate` and `CheckoutClosed` carry. */
type OrderSettlementRollup = {
  readonly final_total_cents: number;
  readonly line_totals: readonly OrderLineTotal[];
  readonly charges_hash: string;
};

const isUnitName = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= MAX_BILLING_UNIT_LENGTH && v.trim() === v;

const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;

/** Answers the `sha256:<64 hex>` hash of `final_total_cents` and `line_totals`. */
export async function computeOrderChargesHash(input: {
  final_total_cents: number;
  line_totals: readonly OrderLineTotal[];
}): Promise<string> {
  return `sha256:${await sha256Hex(stableJson({final_total_cents: input.final_total_cents, line_totals: input.line_totals}))}`;
}

/** Answers what is wrong with the settlement fields, or `null` when they agree or are all absent. */
function validateOrderRollup(input: {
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
  if (typeof charges_hash !== 'string' || !SHA256_HASH_RE.test(charges_hash)) {
    return 'OrderConfirmationMandate charges_hash must be sha256:<64 hex>';
  }
  return null;
}

/**
 * Answers the final settlement of `lineItems` and their charge `receipts`, with one total per billable line. A
 * recurring line, and a fixed line with no charge, settle at what is due now less their discounts.
 */
export async function computeOrderRollup(
  lineItems: readonly LineItem[],
  receipts: readonly ChargeReceipt[],
): Promise<OrderSettlementRollup> {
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
  const charges_hash = await computeOrderChargesHash({final_total_cents, line_totals: lineTotals});
  return {final_total_cents, line_totals: lineTotals, charges_hash};
}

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
 * The merchant-signed AP2 order confirmation of one order. `iat` is Unix seconds, and the id is `ord_mnd_<order_id>`.
 * The constructor links it `confirms` the checkout, the payment mandate and the payment, and throws `RangeError` when
 * the settlement fields do not agree. The engine builds it in `closeCheckout`.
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
  declare readonly metadata?: ReceiptMetadata;
  /** The net total of the order, in integer cents. */
  declare readonly final_total_cents?: number;
  /** The settled total of each billable line of `CartMandate.line_items`. */
  declare readonly line_totals?: readonly OrderLineTotal[];
  /** The `sha256:<64 hex>` hash of `final_total_cents` and `line_totals`. */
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

  /** Verifies that `charges_hash` equals the SHA-256 of `final_total_cents` and `line_totals` when present. */
  async verifyOrderRollupHash(): Promise<void> {
    if (this.final_total_cents === undefined || this.line_totals === undefined || this.charges_hash === undefined) return;
    const expected = await computeOrderChargesHash({
      final_total_cents: this.final_total_cents,
      line_totals: this.line_totals,
    });
    if (this.charges_hash !== expected) {
      throw new RangeError('OrderConfirmationMandate charges_hash does not match canonical line_totals');
    }
  }

  static async create(
    init: ConstructorParameters<typeof OrderConfirmationMandate>[0],
  ): Promise<OrderConfirmationMandate> {
    const order = new OrderConfirmationMandate(init);
    await order.verifyOrderRollupHash();
    return order;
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
    options?: {expectedIssuer?: string; requireExp?: boolean; now?: () => number},
  ): Promise<OrderConfirmationMandate> {
    const currentDate = options?.now ? new Date(options.now() * 1000) : undefined;
    const requiredClaims = options?.requireExp ? ['iss', 'iat', 'exp'] : ['iss', 'iat'];
    const {payload} = await jwtVerify(jws, verifyKey as LaneCryptoKey, {
      algorithms: [...ALLOWED_SIG_ALGS],
      typ: 'ap2+order+jwt',
      requiredClaims,
      ...(options?.expectedIssuer ? {issuer: options.expectedIssuer} : {}),
      ...(currentDate ? {currentDate} : {}),
    });
    if (typeof payload.iss !== 'string' || payload.iss.trim() === '') {
      throw new RangeError('OrderConfirmationMandate iss must be a non-empty string');
    }
    const order = new OrderConfirmationMandate({
      ...(payload as unknown as ConstructorParameters<typeof OrderConfirmationMandate>[0]),
      jws,
    });
    await order.verifyOrderRollupHash();
    return order;
  }
}

/**
 * Verifies the signature, `typ`, `iss` (matching `expectedIssuer` when given) and `iat` of an order confirmation JWS,
 * and its `exp` when present (or required when `requireExp` is true), and answers the `OrderConfirmationMandate`.
 * `options.now` answers Unix seconds and replaces the clock.
 */
export async function verifyOrderConfirmationJws(
  jws: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options?: {expectedIssuer?: string; requireExp?: boolean; now?: () => number},
): Promise<OrderConfirmationMandate> {
  return OrderConfirmationMandate.verifyJws(jws, verifyKey, options);
}

/**
 * The merchant-signed AP2 delivery attestation of one order. `iat` is Unix seconds, and the id is `del_mnd_<order_id>`.
 * The constructor links it `attests_delivery_for` the order confirmation and the checkout. The engine builds it in
 * `closeCheckout` with a delivery, and in `updateCheckoutReceipt`.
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
 * Verifies the signature and the `typ` of a delivery attestation JWS, and its `exp` when it has one, and answers the
 * `DeliveryAttestationMandate`. `options.now` answers Unix seconds and replaces the clock.
 */
export async function verifyDeliveryAttestationJws(
  jws: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options?: {now?: () => number},
): Promise<DeliveryAttestationMandate> {
  return DeliveryAttestationMandate.verifyJws(jws, verifyKey, options);
}

const CHARGE_RECEIPT_TYP = 'lane+charge-receipt+jwt';

/** The billed usage of a charge, the `usage` claim of a `ChargeReceipt`. */
export type ChargeUsage = {
  /** A positive decimal string, such as `"1.5"`, with no trailing fractional zeros. */
  readonly quantity: string;
  /** The billing unit, such as `"gpu_minute"` or `"token"`, 1 to 64 characters with no space at either end. */
  readonly unit: string;
  /** The inclusive start of the usage window. */
  readonly period_start?: Instant;
  /** The exclusive end of the usage window. */
  readonly period_end?: Instant;
};

/** The billed usage that `emitCharge` and `emitCharges` take. */
export type ChargeUsageInput = {
  /** A positive decimal string, such as `"42"` or `"1.5"`. */
  readonly quantity: string;
  /** The billing unit, such as `"gpu_minute"` or `"token"`, 1 to 64 characters with no space at either end. */
  readonly unit: string;
  /** The inclusive start of the usage window. */
  readonly periodStart?: Instant;
  /** The exclusive end of the usage window. */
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

/** The conversions of `ChargeUsage` from its input, and to and from protobuf. */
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

/** The signed claims of a `ChargeReceipt`. `iat` is in Unix seconds, and amounts are in integer cents. */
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
 * The merchant-signed receipt of one charge. AP2 defines no billing event, so a charge is not a mandate. It has no
 * `vct` and no links, and it attaches to the payment mandate that `payment_mandate_id` names. It is not the
 * processor-signed `PaymentReceiptMandate`, nor the order receipt that `updateReceipt` attests. The merchant receives
 * it from `emitCharge` and `mandateGraph`, and checks it with `verifyChargeReceiptJws`. The constructor throws
 * `TypeError` for claims of the wrong shape.
 */
export class ChargeReceipt {
  readonly iss: string;
  readonly jti: string;
  readonly iat: number;
  readonly checkout_id: string;
  /** The `jti` of the payment mandate that the charge attaches to. The processor bills under its live replacement. */
  readonly payment_mandate_id: string;
  /** The id of a line item of the signed cart. Absent for a budget-only checkout. */
  declare readonly line_item_id?: string;
  readonly amount_cents: number;
  /** The merchant's key, by which the processor deduplicates the charge. */
  readonly idempotency_key: string;
  declare readonly reason?: string;
  /** The idempotency key of the charge that comes before this one, when the merchant set it. */
  declare readonly follows?: string;
  declare readonly usage?: ChargeUsage;
  /** The negative discount that a `DiscountLineItem` took off the charge. */
  declare readonly discount_cents?: number;
  /** The proof hash of the evidence of the charge, `sha256:<64 lowercase hex>`, when the merchant sent one. */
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

  /** The receipt id, `jti`. */
  get id(): string {
    return this.jti;
  }

  /** The JWS `typ`. */
  get jwtType(): string {
    return CHARGE_RECEIPT_TYP;
  }

  /** The signed claims. */
  toJwtClaims(): ChargeReceiptClaims {
    return pick(this);
  }

  /** @internal Converts the receipt to the proto `ChargeReceipt`. An unsigned receipt has an empty `jws`. */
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

  /** @internal Reads a proto `ChargeReceipt` from its JWS, which is the record, without a signature check. */
  static fromProto(r: ProtoChargeReceipt): ChargeReceipt {
    return ChargeReceipt.fromJws(r.jws);
  }

  /** Reads the receipt of a JWS that Lane already verified or stored, without a signature check. */
  static fromJws(jws: string): ChargeReceipt {
    return new ChargeReceipt(decodeJwtPayload<ChargeReceiptClaims>(jws), jws);
  }
}

/**
 * Verifies the signature and the `typ` of a charge receipt JWS, and answers the `ChargeReceipt`. `options.now` answers
 * Unix seconds and replaces the clock. Throws `TypeError` for claims of the wrong shape.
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
 * The mandates that connect to a root mandate or a checkout, in the order that the store received them, with every link
 * of each one. A charge is not a mandate, so each charge receipt names its payment mandate in `payment_mandate_id`.
 */
export type MandateGraph = {
  rootId: string;
  mandates: readonly PersistedMandateRecord[];
  links: readonly (MandateLink & {sourceId: string})[];
  /**
   * The signed charge receipts of the checkout, in the order that the store received them, but each charge directly
   * after the chain of the charge that it `follows`.
   */
  chargeReceipts: readonly ChargeReceipt[];
};

/**
 * Answers flat merchant metadata as `ReceiptMetadata`. Throws `WireError` for more than 50 keys and for a value that is
 * not a string, a number or a boolean.
 */
export function flatMetadata(m: JsonObject, field: string): ReceiptMetadata {
  const entries = Object.entries(m);
  if (entries.length > MAX_RECEIPT_METADATA_KEYS) throw new WireError(`${field} has ${entries.length} keys; the most is ${MAX_RECEIPT_METADATA_KEYS}`);
  for (const [key, value] of entries) {
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new WireError(`${field}["${key}"] must be a string, a number or a boolean`);
  }
  return m as Record<string, ReceiptMetadataValue>;
}

const recordFields = (r: PersistedMandateRecord): MessageInitShape<typeof MandateRecordSchema> => ({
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
