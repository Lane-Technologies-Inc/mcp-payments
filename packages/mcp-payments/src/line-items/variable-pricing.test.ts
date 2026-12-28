import {describe, expect, it} from 'vitest';
import {create} from '@bufbuild/protobuf';
import {LineItemPriceSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {QuoteSnapshot, validateLineCharge} from './quote.js';
import {
  BasePrice,
  DiscountPrice,
  FixedPrice,
  VariablePrice,
  addDecimalQuantities,
  computeRatedChargeBounds,
  parsePositiveDecimal,
  type LineItem,
} from './prices.js';
import {DiscountLineItem, defineLineItem} from './line-items.js';
import {
  CHARGE_USAGE,
  ChargeReceipt,
  OrderConfirmationMandate,
  PaymentReceiptMandate,
  computeOrderChargesHash,
  computeOrderRollup,
  verifyChargeReceiptJws,
} from '../mandates/receipts.js';
import {signJws} from '../mandates/mandate.js';
import {generateLaneKeyPair} from '../lib/crypto.js';
import {PaymentReceiptStatusValue} from '../definitions.js';
import type {Instant} from '../lib/instant.js';

describe('VariablePrice unit rate and decimal metering', () => {
  it('validates, freezes, round-trips over protobuf, and merges identical rates on Cart', () => {
    const rate = {unit: 'token', unit_price_cents: 2, per_units: 1000};
    const price = new VariablePrice({billing_terms: '$0.02 per 1,000 tokens', expected_cents: 200, rate});
    expect(price.rate).toEqual(rate);
    expect(Object.isFrozen(price.rate)).toBe(true);

    const proto = create(LineItemPriceSchema, price.toProto());
    const decoded = BasePrice.fromProto(proto);
    expect(decoded).toBeInstanceOf(VariablePrice);
    expect((decoded as VariablePrice).rate).toEqual(rate);

    const estimated = new VariablePrice({billing_terms: '$0.20 per GPU minute', rate: {unit: 'gpu_minute', unit_price_cents: 20, estimated_units: '12.50'}});
    const decodedEst = BasePrice.fromProto(create(LineItemPriceSchema, estimated.toProto())) as VariablePrice;
    expect(decodedEst.rate?.estimated_units).toBe('12.5');
    expect(decodedEst.expectedCents).toBe(250);

    const gpu = defineLineItem({id: 'gpu', title: 'GPU Compute', version: 1});
    const line1 = QuoteSnapshot.line(gpu, {price: new VariablePrice({billing_terms: '$0.20/min', expected_cents: 200, rate: {unit: 'gpu_minute', unit_price_cents: 20}})});
    const line2 = QuoteSnapshot.line(gpu, {price: new VariablePrice({billing_terms: '$0.20/min', expected_cents: 200, rate: {unit: 'gpu_minute', unit_price_cents: 20}})});
    const merged = new QuoteSnapshot().add(line1);
    expect(merged).toBeInstanceOf(QuoteSnapshot);
    const merged2 = (merged as QuoteSnapshot).add(line2);
    expect(merged2).toBeInstanceOf(QuoteSnapshot);
    expect((merged2 as QuoteSnapshot).lineItems[0]!.quantity).toBe(2);
    expect((merged2 as QuoteSnapshot).expectedTotalCents).toBe(400);

    const diffRate = QuoteSnapshot.line(gpu, {price: new VariablePrice({billing_terms: '$0.20/min', expected_cents: 200, rate: {unit: 'gpu_minute', unit_price_cents: 25}})});
    expect((merged as QuoteSnapshot).add(diffRate)).toMatchObject({ok: false, code: 'quote_line_items_conflict'});
  });

  it('rejects invalid VariablePrice rates', () => {
    expect(() => new VariablePrice({billing_terms: 'ok', rate: {unit: '', unit_price_cents: 10}})).toThrow(RangeError);
    expect(() => new VariablePrice({billing_terms: 'ok', rate: {unit: ' gpu_min ', unit_price_cents: 10}})).toThrow(RangeError);
    expect(() => new VariablePrice({billing_terms: 'ok', rate: {unit: 'a'.repeat(65), unit_price_cents: 10}})).toThrow(RangeError);
    expect(() => new VariablePrice({billing_terms: 'ok', rate: {unit: 'gpu_min', unit_price_cents: 0}})).toThrow(RangeError);
    expect(() => new VariablePrice({billing_terms: 'ok', rate: {unit: 'gpu_min', unit_price_cents: 10, per_units: 0}})).toThrow(RangeError);
  });

  it('computes exact BigInt decimal sums and rated charge bounds without float drift', () => {
    expect(parsePositiveDecimal('1.500')).toEqual({digits: 15n, scale: 1, canonical: '1.5'});
    expect(parsePositiveDecimal('0')).toBeNull();
    expect(parsePositiveDecimal('-1')).toBeNull();
    expect(parsePositiveDecimal('01')).toBeNull();
    expect(parsePositiveDecimal('1.1234567890')).toBeNull();

    expect(addDecimalQuantities(['1.5', '2.25', '0.25'])).toBe('4');
    expect(addDecimalQuantities(['0.1', '0.2'])).toBe('0.3');

    expect(computeRatedChargeBounds('1.5', {unit: 'gpu_minute', unit_price_cents: 20})).toEqual({
      floorCents: 30,
      ceilCents: 30,
      defaultCents: 30,
    });
    expect(computeRatedChargeBounds('1200', {unit: 'token', unit_price_cents: 2, per_units: 1000})).toEqual({
      floorCents: 2,
      ceilCents: 3,
      defaultCents: 2,
    });
    expect(computeRatedChargeBounds('100', {unit: 'token', unit_price_cents: 2, per_units: 1000})).toEqual({
      floorCents: 0,
      ceilCents: 1,
      defaultCents: 1,
    });
  });

  it('enforces rated variable math, budget-only validation, and remaining cart discounts across charges', () => {
    const gpu = defineLineItem({id: 'gpu', title: 'GPU', version: 1});
    const promo = new DiscountLineItem({id: 'promo', title: '$2 GPU Credit', version: 1, appliesToLineItemId: 'gpu'});
    const tokens = defineLineItem({id: 'tokens', title: 'Tokens', version: 1});
    const freight = defineLineItem({id: 'freight', title: 'Freight', version: 1});
    const freightPromo = new DiscountLineItem({id: 'fpromo', title: '$1 Freight Credit', version: 1, appliesToLineItemId: 'freight'});
    const lineItems: LineItem[] = [
      QuoteSnapshot.line(gpu, {price: new VariablePrice({billing_terms: '$0.20/min', expected_cents: 1000, rate: {unit: 'gpu_minute', unit_price_cents: 20}})}),
      QuoteSnapshot.line(promo, {price: new DiscountPrice({amount_cents: -200})}),
      QuoteSnapshot.line(tokens, {price: new VariablePrice({billing_terms: '$0.02/1k tokens', expected_cents: 100, rate: {unit: 'token', unit_price_cents: 2, per_units: 1000}})}),
      QuoteSnapshot.line(freight, {price: new VariablePrice({billing_terms: 'actual freight', expected_cents: 500, open: {max_cents_per_charge: 1_000_000}})}),
      QuoteSnapshot.line(freightPromo, {price: new DiscountPrice({amount_cents: -100})}),
    ];

    expect(validateLineCharge({lineItems, lineItemId: 'gpu', amountCents: 100})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems, lineItemId: 'gpu', usage: {quantity: '5', unit: 'token'}})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems, lineItemId: 'gpu', usage: {quantity: '5', unit: 'gpu_minute'}, amountCents: 100})).toMatchObject({ok: false});

    expect(validateLineCharge({lineItems, lineItemId: 'gpu', usage: {quantity: '5', unit: 'gpu_minute'}})).toEqual({
      ok: true,
      amountCents: 0,
      discountCents: -100,
    });
    expect(validateLineCharge({lineItems, lineItemId: 'gpu', usage: {quantity: '10', unit: 'gpu_minute'}, priorDiscountCents: -100})).toEqual({
      ok: true,
      amountCents: 100,
      discountCents: -100,
    });
    expect(validateLineCharge({lineItems, lineItemId: 'gpu', usage: {quantity: '5', unit: 'gpu_minute'}, priorDiscountCents: -200})).toEqual({
      ok: true,
      amountCents: 100,
    });

    expect(validateLineCharge({lineItems, lineItemId: 'tokens', usage: {quantity: '1200', unit: 'token'}, amountCents: 2})).toEqual({ok: true, amountCents: 2});
    expect(validateLineCharge({lineItems, lineItemId: 'tokens', usage: {quantity: '1200', unit: 'token'}, amountCents: 3})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems, lineItemId: 'tokens', usage: {quantity: '1200', unit: 'token'}, amountCents: 4})).toMatchObject({ok: false});

    expect(validateLineCharge({lineItems, lineItemId: 'freight', amountCents: 0, discountCents: -100})).toEqual({
      ok: true,
      amountCents: 0,
      discountCents: -100,
    });
    expect(validateLineCharge({lineItems, lineItemId: 'freight', amountCents: 100, discountCents: -50, priorDiscountCents: -100})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems, lineItemId: 'freight', amountCents: 0})).toMatchObject({ok: false});

    expect(validateLineCharge({lineItems: [], amountCents: 750})).toEqual({ok: true, amountCents: 750});
    expect(validateLineCharge({lineItems: [], lineItemId: 'unknown', amountCents: 750})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems: [], amountCents: 0})).toMatchObject({ok: false});
    expect(validateLineCharge({lineItems: [], amountCents: 750, discountCents: -50})).toMatchObject({ok: false});
  });

  it('signs ChargeReceipt usage and discount, builds OrderConfirmationMandate rollup (line-item and budget-only), and validates PaymentReceiptMandate amount', async () => {
    const key = await generateLaneKeyPair({kid: 'k1'});
    const start = '2026-12-10T10:00:00.000Z' as Instant;
    const end = '2026-12-10T10:15:00.000Z' as Instant;
    const receipt1 = new ChargeReceipt({
      iss: 'https://merchant.example/mcp',
      jti: 'rcp_1',
      iat: 1796900000,
      checkout_id: 'chk_1',
      payment_mandate_id: 'pm_1',
      line_item_id: 'gpu',
      amount_cents: 0,
      discount_cents: -100,
      usage: {quantity: '5.00', unit: 'gpu_minute', period_start: start, period_end: end},
      idempotency_key: 'k1',
    });
    expect(receipt1.usage).toEqual({quantity: '5', unit: 'gpu_minute', period_start: start, period_end: end});
    const jws1 = await signJws(key, receipt1);
    const verified = await verifyChargeReceiptJws(jws1, key.publicKey);
    expect(verified.usage).toEqual(receipt1.usage);
    expect(verified.discount_cents).toBe(-100);

    expect(() =>
      CHARGE_USAGE.fromInput({quantity: '1', unit: 'gpu_minute', periodStart: end, periodEnd: start}),
    ).toThrow(TypeError);

    const receipt2 = new ChargeReceipt({
      iss: 'https://merchant.example/mcp',
      jti: 'rcp_2',
      iat: 1796900100,
      checkout_id: 'chk_1',
      payment_mandate_id: 'pm_1',
      line_item_id: 'gpu',
      amount_cents: 150,
      discount_cents: -100,
      usage: {quantity: '12.5', unit: 'gpu_minute'},
      idempotency_key: 'k2',
    });

    const gpu = defineLineItem({id: 'gpu', title: 'GPU', version: 1});
    const gpuPromo = new DiscountLineItem({id: 'gpu-promo', title: 'Promo', version: 1, appliesToLineItemId: 'gpu'});
    const report = defineLineItem({id: 'report', title: 'Report', version: 1});
    const lineItems: LineItem[] = [
      QuoteSnapshot.line(gpu, {price: new VariablePrice({billing_terms: '$0.20/min', expected_cents: 1000, rate: {unit: 'gpu_minute', unit_price_cents: 20}})}),
      QuoteSnapshot.line(gpuPromo, {price: new DiscountPrice({amount_cents: -200})}),
      QuoteSnapshot.line(report, {price: new FixedPrice({amount_cents: 500})}),
    ];

    const rollup = await computeOrderRollup(lineItems, [receipt1, receipt2]);
    expect(rollup.final_total_cents).toBe(650);
    expect(rollup.line_totals).toEqual([
      {
        line_item_id: 'gpu',
        gross_cents: 350,
        discount_cents: -200,
        amount_cents: 150,
        charge_count: 2,
        total_units: '17.5',
        unit: 'gpu_minute',
        charge_receipt_ids: ['rcp_1', 'rcp_2'],
      },
      {
        line_item_id: 'report',
        gross_cents: 500,
        discount_cents: 0,
        amount_cents: 500,
        charge_count: 0,
        charge_receipt_ids: [],
      },
    ]);

    const budgetReceipt = new ChargeReceipt({
      iss: 'https://merchant.example/mcp',
      jti: 'rcp_bid',
      iat: 1796900150,
      checkout_id: 'chk_bid',
      payment_mandate_id: 'pm_bid',
      amount_cents: 1200,
      idempotency_key: 'bid_win',
    });
    const budgetRollup = await computeOrderRollup([], [budgetReceipt]);
    expect(budgetRollup.final_total_cents).toBe(1200);
    expect(budgetRollup.line_totals).toEqual([
      {
        gross_cents: 1200,
        discount_cents: 0,
        amount_cents: 1200,
        charge_count: 1,
        charge_receipt_ids: ['rcp_bid'],
      },
    ]);
    expect(
      new OrderConfirmationMandate({
        iss: 'https://merchant.example/mcp',
        iat: 1796900200,
        order_id: 'ord_bid',
        checkout_id: 'chk_bid',
        cart_hash: `sha256:${'b'.repeat(64)}`,
        payment_mandate_id: 'pm_bid',
        ...budgetRollup,
      }).final_total_cents,
    ).toBe(1200);

    const order = new OrderConfirmationMandate({
      iss: 'https://merchant.example/mcp',
      iat: 1796900200,
      order_id: 'ord_1',
      checkout_id: 'chk_1',
      cart_hash: `sha256:${'a'.repeat(64)}`,
      payment_mandate_id: 'pm_1',
      ...rollup,
    });
    expect(order.charges_hash).toBe(await computeOrderChargesHash({final_total_cents: rollup.final_total_cents, line_totals: rollup.line_totals}));

    expect(
      () =>
        new OrderConfirmationMandate({
          iss: 'https://merchant.example/mcp',
          iat: 1796900200,
          order_id: 'ord_1',
          checkout_id: 'chk_1',
          cart_hash: `sha256:${'a'.repeat(64)}`,
          payment_mandate_id: 'pm_1',
          final_total_cents: 999,
          line_totals: rollup.line_totals,
          charges_hash: rollup.charges_hash,
        }),
    ).toThrow(RangeError);
    const forgedHashInit = {
      iss: 'https://merchant.example/mcp',
      iat: 1796900200,
      order_id: 'ord_1',
      checkout_id: 'chk_1',
      cart_hash: `sha256:${'a'.repeat(64)}`,
      payment_mandate_id: 'pm_1',
      final_total_cents: rollup.final_total_cents,
      line_totals: rollup.line_totals,
      charges_hash: `sha256:${'f'.repeat(64)}`,
    };
    await expect(OrderConfirmationMandate.create(forgedHashInit)).rejects.toThrow(RangeError);
    await expect(new OrderConfirmationMandate(forgedHashInit).verifyOrderRollupHash()).rejects.toThrow(RangeError);

    const paymentReceipt = new PaymentReceiptMandate({
      iss: 'https://pay.example/client',
      aud: 'https://merchant.example/mcp',
      iat: 1796900200,
      exp: 1796900500,
      payment_mandate_id: 'pm_1',
      payment_id: 'pay_1',
      amount: {value: 650, currency: 'USD'},
      payment_status: {status: PaymentReceiptStatusValue.FundsSettled},
      payment_method_details: {
        environment: 'sandbox',
        cart_hash: `sha256:${'a'.repeat(64)}`,
        checkout_id: 'chk_1',
        order_id: 'ord_1',
        charges_hash: rollup.charges_hash,
      },
    });
    expect(paymentReceipt.amount).toEqual({value: 650, currency: 'USD'});
    expect(paymentReceipt.links).toContainEqual({
      rel: 'settles',
      targetId: 'ord_mnd_ord_1',
      targetHash: rollup.charges_hash,
    });

    expect(
      () =>
        new PaymentReceiptMandate({
          iss: 'https://pay.example/client',
          aud: 'https://merchant.example/mcp',
          iat: 1796900200,
          exp: 1796900500,
          payment_mandate_id: 'pm_1',
          payment_id: 'pay_1',
          amount: {value: -1, currency: 'USD'},
          payment_status: {status: PaymentReceiptStatusValue.FundsSettled},
          payment_method_details: {environment: 'sandbox', cart_hash: `sha256:${'a'.repeat(64)}`},
        }),
    ).toThrow(RangeError);
  });
});
