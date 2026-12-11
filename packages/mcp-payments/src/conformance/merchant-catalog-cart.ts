/**
 * @file Merchant domain conformance checks for `CatalogService` and `CartService` (including cart freeze on
 * `CheckoutService.RequirePayment`).
 */

import type {Cart as ProtoCart} from '@getonlane/mcp-payments-proto/processor/v1';
import {Cart} from '../catalog/cart.js';
import {DiscountPrice, FixedPrice, VariablePrice} from '../catalog/prices.js';
import {DiscountProduct, HttpProducts, lineFields} from '../catalog/products.js';
import {CURRENCY} from '../definitions.js';
import {parseUnsignedMandates, signMandates, signedMandatesToProto} from '../signer/signing-hook.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {
  ARGS_HASH,
  CALLER,
  CheckUnsupported,
  caseOf,
  expectThat,
  runCheck,
  type ConformanceContext,
  type Outcome,
} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

const line = (lineItemId: string, price: FixedPrice | VariablePrice) =>
  lineFields({item: {id: lineItemId, title: 'Conformance line'}, price});

const linesOf = (res: Outcome): readonly {id: string; quantity: number}[] => {
  expectThat(res.outcome.case === 'cart', `the cart rpc answered ${caseOf(res)}`);
  return Cart.fromProto(res.outcome.value as ProtoCart).lineItems;
};

/** Runs `CatalogService` and `CartService` conformance checks (`catalog.round_trip` and `cart.*`). */
export async function runMerchantCatalogCartChecks(ctx: ConformanceContext): Promise<ConformanceCheck[]> {
  const results: ConformanceCheck[] = [];
  const {rpc, run, activeDeclared, resource, signer} = ctx;

  if (ctx.shouldInclude([SERVICE_IDS.catalog])) {
    results.push(
      await runCheck('catalog.round_trip', [SERVICE_IDS.catalog], activeDeclared, async () => {
        const products = new HttpProducts(ctx.transport);
        const id = `conformance-${run}`;
        const promoId = `conformance-promo-${run}`;
        await products.create({id, title: 'Conformance product'});
        expectThat((await products.get(id))?.title === 'Conformance product', 'GetProduct did not answer the created product');
        const updated = await products.update(id, {title: 'Conformance product updated'});
        expectThat(updated.title === 'Conformance product updated', 'UpdateProduct did not update title');
        expectThat((await products.list()).some((p) => p.id === id), 'ListProducts did not list the created product');
        const syncRes = await products.sync([new DiscountProduct({id: promoId, title: 'Conformance promo', appliesToProductId: id})], {mode: 'upsert'});
        expectThat(syncRes.mode === 'upsert' && syncRes.created + syncRes.updated >= 1, 'SyncCatalog upsert did not record DiscountProduct');
        const syncedPromo = await products.get(promoId);
        expectThat(syncedPromo instanceof DiscountProduct && syncedPromo.appliesToProductId === id, 'GetProduct did not preserve DiscountProduct target');
        await products.archive(promoId);
        await products.archive(id);
        expectThat((await products.get(id)) === null, 'GetProduct answered an archived product');
        expectThat(!(await products.list()).some((p) => p.id === id), 'ListProducts listed an archived product');
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.cart])) {
    results.push(
      await runCheck('cart.round_trip', [SERVICE_IDS.cart], activeDeclared, async () => {
        const cartId = `conformance-cart-${run}`;
        expectThat(linesOf(await rpc.cart.addCartLine({cartId, caller: CALLER, ...line('a', new FixedPrice({amount_cents: 100}))})).length === 1, 'AddCartLine did not answer one line');
        expectThat(linesOf(await rpc.cart.addCartLine({cartId, caller: CALLER, ...line('b', new FixedPrice({amount_cents: 200}))})).length === 2, 'AddCartLine did not answer two lines');
        expectThat(linesOf(await rpc.cart.getCart({cartId, caller: CALLER})).length === 2, 'GetCart did not answer the two lines');
        expectThat(linesOf(await rpc.cart.removeCartLine({cartId, caller: CALLER, lineItemId: 'a'})).map((l) => l.id).join() === 'b', 'RemoveCartLine did not remove the line');
        expectThat(linesOf(await rpc.cart.clearCart({cartId, caller: CALLER})).length === 0, 'ClearCart did not empty the cart');
      }),
    );

    results.push(
      await runCheck('cart.conflicting_lines', [SERVICE_IDS.cart], activeDeclared, async () => {
        const cartId = `conformance-conflict-${run}`;
        linesOf(await rpc.cart.addCartLine({cartId, caller: CALLER, ...line('a', new FixedPrice({amount_cents: 100}))}));
        const res = await rpc.cart.addCartLine({cartId, caller: CALLER, ...line('a', new VariablePrice({billing_terms: 'per use'}))});
        expectThat(caseOf(res) === 'refusal:ap2_cart_lines_conflict', `a conflicting line answered ${caseOf(res)}`);
      }),
    );

    results.push(
      await runCheck('cart.idempotent_add', [SERVICE_IDS.cart], activeDeclared, async () => {
        const cartId = `conformance-idempotent-${run}`;
        const add = () => rpc.cart.addCartLine({cartId, caller: CALLER, idempotencyKey: `conformance-${run}`, ...line('a', new FixedPrice({amount_cents: 100}))});
        await add();
        const lines = linesOf(await add());
        expectThat(lines.length === 1 && lines[0]!.quantity === 1, 'a repeat of one idempotency key recorded the line twice');
      }),
    );

    results.push(
      await runCheck('cart.discount_rules', [SERVICE_IDS.cart], activeDeclared, async () => {
        const cartId = `conformance-discount-${run}`;
        linesOf(await rpc.cart.addCartLine({cartId, caller: CALLER, ...line('item', new FixedPrice({amount_cents: 200}))}));
        const promo = new DiscountProduct({id: 'promo', title: '$0.50 off', appliesToProductId: 'item'});
        const withPromo = await rpc.cart.addCartLine({
          cartId,
          caller: CALLER,
          ...lineFields({item: promo, price: new DiscountPrice({amount_cents: -50})}),
        });
        expectThat(withPromo.outcome.case === 'cart', `adding DiscountProduct answered ${caseOf(withPromo)}`);
        if (withPromo.outcome.case === 'cart') {
          const cart = Cart.fromProto(withPromo.outcome.value);
          expectThat(cart.predictedBudgetCents === 150, `expected discounted predictedBudgetCents 150, got ${cart.predictedBudgetCents}`);
        }
        const invalidAttach = await rpc.cart.addCartLine({
          cartId,
          caller: CALLER,
          itemRef: {case: 'item', value: {id: 'plain-bad', title: 'Plain'}},
          price: {type: {case: 'discount', value: {amountCents: -50n}}},
          currency: CURRENCY,
        });
        expectThat(invalidAttach.outcome.case === 'refusal', `attaching DiscountPrice to a non-discount product answered ${caseOf(invalidAttach)}`);
        await rpc.cart.clearCart({cartId, caller: CALLER});
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.cart, SERVICE_IDS.checkout])) {
    results.push(
      await runCheck('cart.frozen', [SERVICE_IDS.cart, SERVICE_IDS.checkout], activeDeclared, async () => {
        const cartId = `conformance-frozen-${run}`;
        linesOf(await rpc.cart.addCartLine({cartId, caller: CALLER, ...line('a', new FixedPrice({amount_cents: 100}))}));
        const req = {
          cartId,
          caller: CALLER,
          tool: 'conformance_tool',
          argsHash: ARGS_HASH,
          ...(resource ? {resource: resource.href} : {}),
          ...(signer ? {clientSigning: true} : {}),
        };
        let paid = await rpc.checkout.requirePayment(req).catch((err: unknown) => {
          if (err instanceof LaneManagedApiError && err.code === 'unimplemented') {
            throw new CheckUnsupported('RequirePayment answered unimplemented');
          }
          throw err;
        });
        if (signer && paid.outcome.case === 'signingRequired') {
          const prepared = parseUnsignedMandates(paid.outcome.value.mandates, 'conformance.signing_required');
          const signedMandates = signedMandatesToProto(await signMandates(prepared, signer));
          paid = await rpc.checkout.requirePayment({...req, signedMandates});
        }
        expectThat(paid.outcome.case === 'paymentRequired', `RequirePayment answered ${caseOf(paid)}`);
        const res = await rpc.cart.addCartLine({cartId, caller: CALLER, ...line('b', new FixedPrice({amount_cents: 100}))});
        expectThat(caseOf(res) === 'refusal:ap2_cart_frozen', `a change of a frozen cart answered ${caseOf(res)}`);
      }),
    );
  }

  return results;
}
