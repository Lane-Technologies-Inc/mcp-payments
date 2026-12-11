import {create, fromBinary, toBinary, type DescMessage, type MessageInitShape, type MessageShape} from '@bufbuild/protobuf';
import {LineItemPriceSchema, LineItemSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {CartSchema, LineItemDefinitionSchema, ProductUploadSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {Cart, cartDiscountRefusal, discountCentsFor} from './cart.js';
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
  DiscountProduct,
  defineProduct,
  definitionFields,
  definitionOf,
  isDiscountProduct,
  lineFields,
  productFields,
  productHash,
  productOf,
} from './products.js';
import {requirePaymentFields} from '../checkout/handoff.js';
import {CartMandate, computeCartHash, verifyCartMandateIntegrity} from '../mandates/cart-mandate.js';

const wire = <D extends DescMessage>(schema: D, init: MessageInitShape<D>): MessageShape<D> =>
  fromBinary(schema, toBinary(schema, create(schema, init)));

describe('DiscountPrice and DiscountProduct primitives', () => {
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

  it('constructs DiscountProduct with a required non-empty appliesToProductId that cannot equal id', () => {
    const promo = new DiscountProduct({
      id: 'promo-spring',
      title: 'Spring $5 Off',
      appliesToProductId: ' report ',
    });
    expect(isDiscountProduct(promo)).toBe(true);
    expect(promo.appliesToProductId).toBe('report');
    expect(Object.isFrozen(promo)).toBe(true);

    const promoOtherTarget = new DiscountProduct({
      id: 'promo-spring',
      title: 'Spring $5 Off',
      appliesToProductId: 'other',
    });
    expect(productHash(promo)).not.toBe(productHash(promoOtherTarget));

    expect(() => new DiscountProduct({id: 'p1', title: 'Bad', appliesToProductId: ''})).toThrow(TypeError);
    expect(() => new DiscountProduct({id: 'p1', title: 'Bad', appliesToProductId: '   '})).toThrow(TypeError);
    expect(() => new DiscountProduct({id: 'p1', title: 'Self', appliesToProductId: 'p1'})).toThrow(RangeError);
    expect(() =>
      defineProduct({id: 'p1', title: 'Sneaky', appliesToProductId: 'report'} as Parameters<typeof defineProduct>[0]),
    ).toThrow(TypeError);
    expect(defineProduct(promo)).toBeInstanceOf(DiscountProduct);
  });

  it('allows attaching DiscountPrice exclusively to DiscountProduct and errors everywhere else', () => {
    const report = defineProduct({id: 'report', title: 'Executive report'});
    const promo = new DiscountProduct({id: 'promo-5', title: '$5 Off Report', appliesToProductId: 'report'});
    const discount = new DiscountPrice({amount_cents: -500});

    const discountLine = Cart.line(promo, {price: discount});
    expect(discountLine).toMatchObject({
      id: 'promo-5',
      applies_to_id: 'report',
      price: {type: 'discount', amount_cents: -500},
    });

    expect(() => Cart.line(report, {price: discount})).toThrow(TypeError);
    const spoofed = {...report, appliesToProductId: 'other'};
    expect(() => Cart.line(spoofed, {price: discount})).toThrow(TypeError);
    expect(() => Cart.line(promo, {price: new FixedPrice({amount_cents: 500})})).toThrow(TypeError);
    expect(() => Cart.line(promo, {price: new VariablePrice({billing_terms: 'per call'})})).toThrow(TypeError);
    expect(() => Cart.line(promo, {price: new RecurringPrice({amount_cents: 500, frequency: 'MONTHLY'})})).toThrow(TypeError);

    expect(() => lineFields({item: report, price: discount})).toThrow(TypeError);
    expect(() => lineFields({item: promo, price: new FixedPrice({amount_cents: 500})})).toThrow(TypeError);
    expect(() =>
      requirePaymentFields('cart_1', {
        caller: {sub: 'buyer_1', clientId: 'agent_1'},
        tool: 'buy',
        argsHash: '0'.repeat(64),
        price: discount,
      }),
    ).toThrow(TypeError);
    expect(() =>
      requirePaymentFields('cart_1', {
        caller: {sub: 'buyer_1', clientId: 'agent_1'},
        tool: 'buy',
        argsHash: '0'.repeat(64),
        item: report,
        price: discount,
      }),
    ).toThrow(TypeError);
  });

  it('computes net totals, supports merging and partial removal, and validates cart-level discount targets', () => {
    const report = defineProduct({id: 'report', title: 'Executive report'});
    const promo = new DiscountProduct({id: 'promo-5', title: '$5 Off', appliesToProductId: 'report'});
    const reportLine = Cart.line(report, {price: new FixedPrice({amount_cents: 1500})});
    const promoLine = Cart.line(promo, {price: new DiscountPrice({amount_cents: -500})});

    let cart = new Cart().add(reportLine) as Cart;
    cart = cart.add(promoLine) as Cart;
    expect([cart.predictedBudgetCents, cart.dueNowCents]).toEqual([1000, 1000]);
    expect(discountCentsFor(cart.lineItems, 'report')).toBe(-500);
    expect(cartDiscountRefusal(cart.lineItems)).toBeNull();

    const doubled = cart.add(promoLine) as Cart;
    expect(doubled.lineItems.find((p) => p.id === 'promo-5')).toMatchObject({
      quantity: 2,
      price: {type: 'discount', amount_cents: -1000},
    });
    expect(doubled.predictedBudgetCents).toBe(500);

    const halved = doubled.remove('promo-5', 1) as Cart;
    expect(halved.lineItems.find((p) => p.id === 'promo-5')).toMatchObject({
      quantity: 1,
      price: {type: 'discount', amount_cents: -500},
    });
    expect(halved.predictedBudgetCents).toBe(1000);

    const orphan = new Cart([{lineItem: promoLine}]);
    expect(cartDiscountRefusal(orphan.lineItems)).toMatch(/not a non-discount line item on the cart/);

    const excessive = new Cart([
      {lineItem: reportLine},
      {lineItem: Cart.line(promo, {price: new DiscountPrice({amount_cents: -2000})})},
    ]);
    expect(cartDiscountRefusal(excessive.lineItems)).toMatch(/exceed its price/);
  });

  it('round-trips DiscountPrice, DiscountProduct, and LineItem across protobuf and CartMandate integrity checks', () => {
    const report = defineProduct({id: 'report', title: 'Executive report'});
    const promo = new DiscountProduct({id: 'promo-5', title: '$5 Off', appliesToProductId: 'report'});
    const discount = new DiscountPrice({amount_cents: -500});

    const priceBack = BasePrice.fromProto(wire(LineItemPriceSchema, discount.toProto()));
    expect(priceBack).toBeInstanceOf(DiscountPrice);
    if (!(priceBack instanceof DiscountPrice)) throw new Error('expected DiscountPrice');
    expect(priceBack.amount_cents).toBe(-500);

    const defWire = wire(LineItemDefinitionSchema, definitionFields(promo));
    const defBack = definitionOf(defWire);
    expect(defBack).toBeInstanceOf(DiscountProduct);
    expect((defBack as DiscountProduct).appliesToProductId).toBe('report');

    const uploadWire = wire(ProductUploadSchema, productFields(promo));
    const uploadBack = productOf(uploadWire);
    expect(uploadBack).toBeInstanceOf(DiscountProduct);
    expect((uploadBack as DiscountProduct).appliesToProductId).toBe('report');

    const reportLine = Cart.line(report, {price: new FixedPrice({amount_cents: 1500})});
    const promoLine = Cart.line(promo, {price: discount});
    const cart = new Cart([{lineItem: reportLine}, {lineItem: promoLine}], 'chk_disc_1');
    const cartBack = Cart.fromProto(wire(CartSchema, cart.toProto('cart_1')));
    expect([cartBack.predictedBudgetCents, cartBack.dueNowCents]).toEqual([1000, 1000]);
    expect(cartBack.lineItems[1]).toMatchObject({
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
      lineItems: cart.lineItems,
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
      line_items: cart.lineItems,
      maximum_total_cents: 1000,
      currency: 'USD',
      accepted_processors: ['https://pay.example/client'],
    });
    expect(verifyCartMandateIntegrity(mandate)).toEqual({ok: true, cartHash});
  });
});
