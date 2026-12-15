import {create, fromBinary, toBinary, type DescMessage, type MessageInitShape, type MessageShape} from '@bufbuild/protobuf';
import {LineItemPriceSchema, LineItemSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {CartSchema, LineItemDefinitionSchema, LineItemUploadSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {BillingSessionSnapshot, cartDiscountRefusal, discountCentsFor} from './cart.js';
import {
  BasePrice,
  DiscountPrice,
  FixedPrice,
  LINE_ITEM,
  RecurringPrice,
  VariablePrice,
  lineItemFromWire,
} from './prices.js';
import {
  DiscountLineItem,
  defineLineItem,
  definitionFields,
  definitionOf,
  isDiscountLineItem,
  lineFields,
  lineItemFields,
  lineItemHash,
  lineItemOf,
} from './line-items.js';
import {startBillingSessionFields} from '../checkout/handoff.js';
import {CartMandate, computeCartHash, verifyCartMandateIntegrity} from '../mandates/cart-mandate.js';

const wire = <D extends DescMessage>(schema: D, init: MessageInitShape<D>): MessageShape<D> =>
  fromBinary(schema, toBinary(schema, create(schema, init)));

describe('DiscountPrice and DiscountLineItem primitives', () => {
  it('constructs DiscountPrice only for strictly negative integer cents and exposes negative totals', () => {
    const off = new DiscountPrice({amount_cents: -500});
    expect(off).toMatchObject({type: 'discount', amount_cents: -500});
    expect([off.quotedCents, off.dueNowCents]).toEqual([-500, -500]);
    expect(JSON.stringify(off)).toBe('{"type":"discount","amount_cents":-500}');
    expect(Object.isFrozen(off)).toBe(true);

    for (const bad of [0, 1, 500, -0.5, Number.NaN, -Infinity, Number.MIN_SAFE_INTEGER - 1]) {
      expect(() => new DiscountPrice({amount_cents: bad})).toThrow(RangeError);
    }
  });

  it('constructs DiscountLineItem with a required non-empty appliesToLineItemId that cannot equal id', () => {
    const promo = new DiscountLineItem({
      id: 'promo-spring',
      title: 'Spring $5 Off',
      appliesToLineItemId: ' report ',
    });
    expect(isDiscountLineItem(promo)).toBe(true);
    expect(promo.appliesToLineItemId).toBe('report');
    expect(Object.isFrozen(promo)).toBe(true);

    const promoOtherTarget = new DiscountLineItem({
      id: 'promo-spring',
      title: 'Spring $5 Off',
      appliesToLineItemId: 'other',
    });
    expect(lineItemHash(promo)).not.toBe(lineItemHash(promoOtherTarget));

    expect(() => new DiscountLineItem({id: 'p1', title: 'Bad', appliesToLineItemId: ''})).toThrow(TypeError);
    expect(() => new DiscountLineItem({id: 'p1', title: 'Bad', appliesToLineItemId: '   '})).toThrow(TypeError);
    expect(() => new DiscountLineItem({id: 'p1', title: 'Self', appliesToLineItemId: 'p1'})).toThrow(RangeError);
    expect(() =>
      defineLineItem({id: 'p1', title: 'Sneaky', appliesToLineItemId: 'report'} as Parameters<typeof defineLineItem>[0]),
    ).toThrow(TypeError);
    expect(defineLineItem(promo)).toBeInstanceOf(DiscountLineItem);
  });

  it('allows attaching DiscountPrice exclusively to DiscountLineItem and errors everywhere else', () => {
    const report = defineLineItem({id: 'report', title: 'Executive report'});
    const promo = new DiscountLineItem({id: 'promo-5', title: '$5 Off Report', appliesToLineItemId: 'report'});
    const discount = new DiscountPrice({amount_cents: -500});

    const discountLine = BillingSessionSnapshot.line(promo, {price: discount});
    expect(discountLine).toMatchObject({
      id: 'promo-5',
      applies_to_id: 'report',
      price: {type: 'discount', amount_cents: -500},
    });

    expect(() => BillingSessionSnapshot.line(report, {price: discount})).toThrow(TypeError);
    const spoofed = {...report, appliesToLineItemId: 'other'};
    expect(() => BillingSessionSnapshot.line(spoofed, {price: discount})).toThrow(TypeError);
    expect(() => BillingSessionSnapshot.line(promo, {price: new FixedPrice({amount_cents: 500})})).toThrow(TypeError);
    expect(() => BillingSessionSnapshot.line(promo, {price: new VariablePrice({billing_terms: 'per call'})})).toThrow(TypeError);
    expect(() => BillingSessionSnapshot.line(promo, {price: new RecurringPrice({amount_cents: 500, frequency: 'MONTHLY'})})).toThrow(TypeError);

    expect(() => lineFields({item: report, price: discount})).toThrow(TypeError);
    expect(() => lineFields({item: promo, price: new FixedPrice({amount_cents: 500})})).toThrow(TypeError);
    expect(() =>
      startBillingSessionFields('sess_1', {
        caller: {sub: 'buyer_1'},
        tool: 'buy',
        argsHash: '0'.repeat(64),
        price: discount,
      }),
    ).toThrow(TypeError);
    expect(() =>
      startBillingSessionFields('sess_1', {
        caller: {sub: 'buyer_1'},
        tool: 'buy',
        argsHash: '0'.repeat(64),
        item: report,
        price: discount,
      }),
    ).toThrow(TypeError);
  });

  it('computes net totals, supports merging and partial removal, and validates session-level discount targets', () => {
    const report = defineLineItem({id: 'report', title: 'Executive report'});
    const promo = new DiscountLineItem({id: 'promo-5', title: '$5 Off', appliesToLineItemId: 'report'});
    const reportLine = BillingSessionSnapshot.line(report, {price: new FixedPrice({amount_cents: 1500})});
    const promoLine = BillingSessionSnapshot.line(promo, {price: new DiscountPrice({amount_cents: -500})});

    let session = new BillingSessionSnapshot().add(reportLine) as BillingSessionSnapshot;
    session = session.add(promoLine) as BillingSessionSnapshot;
    expect([session.predictedBudgetCents, session.dueNowCents]).toEqual([1000, 1000]);
    expect(discountCentsFor(session.lineItems, 'report')).toBe(-500);
    expect(cartDiscountRefusal(session.lineItems)).toBeNull();

    const doubled = session.add(promoLine) as BillingSessionSnapshot;
    expect(doubled.lineItems.find((p) => p.id === 'promo-5')).toMatchObject({
      quantity: 2,
      price: {type: 'discount', amount_cents: -1000},
    });
    expect(doubled.predictedBudgetCents).toBe(500);

    const halved = doubled.remove('promo-5', 1) as BillingSessionSnapshot;
    expect(halved.lineItems.find((p) => p.id === 'promo-5')).toMatchObject({
      quantity: 1,
      price: {type: 'discount', amount_cents: -500},
    });
    expect(halved.predictedBudgetCents).toBe(1000);

    const orphan = new BillingSessionSnapshot([{lineItem: promoLine}]);
    expect(cartDiscountRefusal(orphan.lineItems)).toMatch(/not a non-discount line item on the billing session/);

    const excessive = new BillingSessionSnapshot([
      {lineItem: reportLine},
      {lineItem: BillingSessionSnapshot.line(promo, {price: new DiscountPrice({amount_cents: -2000})})},
    ]);
    expect(cartDiscountRefusal(excessive.lineItems)).toMatch(/exceed its price/);
  });

  it('round-trips DiscountPrice, DiscountLineItem, and LineItem across protobuf and CartMandate integrity checks', () => {
    const report = defineLineItem({id: 'report', title: 'Executive report'});
    const promo = new DiscountLineItem({id: 'promo-5', title: '$5 Off', appliesToLineItemId: 'report'});
    const discount = new DiscountPrice({amount_cents: -500});

    const priceBack = BasePrice.fromProto(wire(LineItemPriceSchema, discount.toProto()));
    expect(priceBack).toBeInstanceOf(DiscountPrice);
    if (!(priceBack instanceof DiscountPrice)) throw new Error('expected DiscountPrice');
    expect(priceBack.amount_cents).toBe(-500);

    const defWire = wire(LineItemDefinitionSchema, definitionFields(promo));
    const defBack = definitionOf(defWire);
    expect(defBack).toBeInstanceOf(DiscountLineItem);
    expect((defBack as DiscountLineItem).appliesToLineItemId).toBe('report');

    const uploadWire = wire(LineItemUploadSchema, lineItemFields(promo));
    const uploadBack = lineItemOf(uploadWire);
    expect(uploadBack).toBeInstanceOf(DiscountLineItem);
    expect((uploadBack as DiscountLineItem).appliesToLineItemId).toBe('report');

    const reportLine = BillingSessionSnapshot.line(report, {price: new FixedPrice({amount_cents: 1500})});
    const promoLine = BillingSessionSnapshot.line(promo, {price: discount});
    const session = new BillingSessionSnapshot([{lineItem: reportLine}, {lineItem: promoLine}], 'chk_disc_1');
    const sessionBack = BillingSessionSnapshot.fromProto(wire(CartSchema, session.toProto('sess_1')));
    expect([sessionBack.predictedBudgetCents, sessionBack.dueNowCents]).toEqual([1000, 1000]);
    expect(sessionBack.lineItems[1]).toMatchObject({
      id: 'promo-5',
      applies_to_id: 'report',
      price: {type: 'discount', amount_cents: -500},
    });

    expect(() =>
      LINE_ITEM.fromProto(
        wire(LineItemSchema, {
          id: 'bad',
          version: 1,
          title: 'Bad',
          quantity: 1,
          price: discount.toProto(),
        }),
        'line',
      ),
    ).toThrow(/applies_to_id/);

    expect(() =>
      lineItemFromWire({
        id: 'bad',
        version: 1,
        title: 'Bad',
        quantity: 1,
        price: {type: 'discount', amount_cents: -100},
      }),
    ).toThrow(RangeError);

    expect(() =>
      lineItemFromWire({
        id: 'bad',
        version: 1,
        title: 'Bad',
        quantity: 1,
        applies_to_id: 'report',
        price: {type: 'fixed', amount_cents: 100},
      }),
    ).toThrow(RangeError);

    const toolCall = {tool_name: 'buy', args_hash: '0'.repeat(64)};
    const cartHash = computeCartHash({
      resource: 'https://shop.example/mcp',
      checkoutId: 'chk_disc_1',
      sessionOwner: 'buyer_1',
      toolCall,
      lineItems: session.lineItems,
      maximumTotalCents: 1000,
      acceptedProcessors: ['https://pay.example/client'],
    });
    const mandate = new CartMandate({
      iss: 'https://shop.example/mcp',
      sub: 'buyer_1',
      jti: 'cm_disc_1',
      iat: 1_790_000_000,
      exp: 1_790_000_900,
      checkout_id: 'chk_disc_1',
      cart_hash: cartHash,
      tool_call: toolCall,
      line_items: session.lineItems,
      maximum_total_cents: 1000,
      currency: 'USD',
      accepted_processors: ['https://pay.example/client'],
    });
    expect(verifyCartMandateIntegrity(mandate)).toEqual({ok: true, cartHash});
  });
});
