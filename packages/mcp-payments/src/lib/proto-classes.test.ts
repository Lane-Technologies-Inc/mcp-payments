import {create, fromBinary, toBinary, type DescMessage, type MessageInitShape, type MessageShape} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {BasePrice, CART_LINE, FixedPrice, RecurringPrice, VariablePrice, type CartLinePrice, type CartMandateProduct} from '../catalog/prices.js';
import {Cart} from '../catalog/cart.js';
import {Checkout} from '../checkout/checkout.js';
import {CartSchema, ChargeReceiptSchema, CheckoutSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {CartLinePriceSchema, CartLineSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {generateLaneKeyPair} from './crypto.js';
import {CheckoutState} from './proto.js';
import {signJws} from '../mandates/mandate.js';
import {ChargeReceipt} from '../mandates/receipts.js';

const wire = <D extends DescMessage>(schema: D, init: MessageInitShape<D>): MessageShape<D> => fromBinary(schema, toBinary(schema, create(schema, init)));

const line = (product_id: string, price: CartLinePrice): CartMandateProduct => ({product_id, product_version: 1, title: product_id, quantity: 2, price});

describe('the classes own their conversion', () => {
  it.each<[string, CartLinePrice]>([
    ['fixed', new FixedPrice({amount_cents: 0})],
    ['variable', new VariablePrice({billing_terms: '$1 per call', quote_cents: 500})],
    ['variable without a quote', new VariablePrice({billing_terms: '$1 per call'})],
    ['recurring', new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY', quote_cents: 10_800})],
  ])('a %s price round trips through BasePrice.fromProto, with its own properties unchanged', (_name, price) => {
    const back = BasePrice.fromProto(wire(CartLinePriceSchema, price.toProto()));
    expect(back).toBeInstanceOf(price.constructor);
    expect(JSON.stringify(back)).toBe(JSON.stringify(price));
  });

  it('a cart round trips through Cart.fromProto with its lines, buyer fields and the checkout that froze it', () => {
    const cart = new Cart([{product: line('a', new FixedPrice({amount_cents: 300})), requiredBuyerFields: ['email']}, {product: line('b', new VariablePrice({billing_terms: 't'}))}], 'chk_1');
    const back = Cart.fromProto(wire(CartSchema, cart.toProto('cart_1')));
    expect(back.entries()).toEqual(cart.entries().map((e) => ({...e, requiredBuyerFields: e.requiredBuyerFields ?? []})));
    expect([back.frozenFor, back.quotedCents, back.dueNowCents]).toEqual(['chk_1', 300, 300]);
    expect(wire(CartSchema, cart.toProto('cart_1')).cartId).toBe('cart_1');
    expect(Cart.fromProto(wire(CartSchema, new Cart().toProto('c'))).frozenFor).toBeUndefined();
  });

  it('a checkout round trips through Checkout.fromProto', () => {
    const checkout = new Checkout({
      checkoutId: 'chk_1',
      version: 3,
      state: CheckoutState.Authorized,
      updatedAt: '2026-12-08T12:00:00.250Z',
      cartMandateJws: 'a.b.c',
      cartId: 'cart_1',
      authorization: {paymentMandateId: 'pm_1', processorClientId: 'proc', at: '2026-12-08T12:00:00.000Z'},
    });
    expect({...Checkout.fromProto(wire(CheckoutSchema, checkout.toProto()))}).toEqual({...checkout});
  });

  it('a charge receipt round trips through ChargeReceipt.fromProto from its JWS', async () => {
    const key = await generateLaneKeyPair({kid: 'k'});
    const claims = {iss: 'https://shop.example/mcp', jti: 'rcp_1', iat: 1_790_000_000, checkout_id: 'chk_1', payment_mandate_id: 'pm_1', product_id: 'p', amount_cents: 300, idempotency_key: 'k1'};
    const jws = await signJws(key, new ChargeReceipt(claims));
    const receipt = new ChargeReceipt(claims, jws);
    const msg = wire(ChargeReceiptSchema, receipt.toProto());
    expect([msg.id, msg.amountCents, msg.jws]).toEqual(['rcp_1', 300n, jws]);
    expect(ChargeReceipt.fromProto(msg)).toEqual(receipt);
  });

  it('CART_LINE keeps the signed snake_case line, own property for own property', () => {
    const l = line('a', new RecurringPrice({amount_cents: 100, frequency: 'WEEKLY'}));
    expect(JSON.stringify(CART_LINE.fromProto(wire(CartLineSchema, CART_LINE.toProto(l)), 'line'))).toBe(JSON.stringify(l));
  });

  it('declares toProto abstract on BasePrice, so a subclass without it does not compile', () => {
    // @ts-expect-error a price subclass must implement the abstract toProto
    class Bare extends BasePrice<'fixed'> {
      constructor() {
        super('fixed', {});
      }
      get quotedCents() {
        return 0;
      }
      get dueNowCents() {
        return 0;
      }
    }
    expect(new Bare().type).toBe('fixed');
  });
});
