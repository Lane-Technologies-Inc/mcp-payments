import {create} from '@bufbuild/protobuf';
import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BillingService,
  CheckoutService,
  QuoteSchema,
  QuoteService,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {describe, expect, expectTypeOf, it} from 'vitest';
import {createLanePayments, PaymentNotAdmitted, type BillingRecordedResult, type FrozenQuote, type PaidCheckout, type PricingUpdatedResult, type Quote} from '../index.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const CALLER = {sub: 'usr_not_admitted', clientResource: 'https://agent.example/mcp'};
const refusal = (code: RefusalCode) => async () => ({outcome: {case: 'refusal' as const, value: {code, message: 'no'}}});

function lane(serve: Parameters<typeof laneMock>[0]) {
  return createLanePayments({clientId: 'mcpc_na', clientSecret: 'mcps_test_na', resource: new URL('https://shop.na.example/mcp'), fetchImpl: laneMock(serve).fetch});
}

describe('an operation the buyer has not approved, or that Lane refuses, throws PaymentNotAdmitted', () => {
  it('types each operation by its admitted answer only', () => {
    expectTypeOf<Awaited<ReturnType<Quote['freeze']>>>().toEqualTypeOf<FrozenQuote>();
    expectTypeOf<Awaited<ReturnType<Quote['checkout']>>>().toEqualTypeOf<PaidCheckout>();
    expectTypeOf<Awaited<ReturnType<Quote['emitCharge']>>>().toEqualTypeOf<BillingRecordedResult>();
    expectTypeOf<Awaited<ReturnType<Quote['updatePricing']>>>().toEqualTypeOf<PricingUpdatedResult>();
  });

  it('throws for a refused freeze on the raw client path, with the refusal as its outcome and MCP result', async () => {
    const payments = lane((on) => on.service(QuoteService, {freezeQuote: refusal(RefusalCode.QUOTE_EMPTY)}));
    const err = await payments.as(CALLER).quote('q_empty').freeze().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentNotAdmitted);
    expect(err).toMatchObject({status: 'refused', outcome: {paid: false, stage: 'refused', errorCode: 'quote_empty'}});
    expect(JSON.parse((err as PaymentNotAdmitted).result.content[0]!.text)).toEqual({error: 'quote_empty', message: 'no'});
  });

  it('throws for a freeze without a caller', async () => {
    const err = await lane(() => {}).as(null).quote('q_anon').freeze().catch((e: unknown) => e);
    expect(err).toMatchObject({name: 'PaymentNotAdmitted', status: 'refused', outcome: {errorCode: 'caller_unauthenticated'}});
  });

  it('throws quote_not_frozen for a checkout of a quote that is not frozen, without an OpenCheckout call', async () => {
    const mock = laneMock((on) => {
      on.service(QuoteService, {getQuote: async (req) => ({outcome: {case: 'quote', value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD'})}})});
      on.service(CheckoutService, {openCheckout: refusal(RefusalCode.NOT_FOUND)});
    });
    const payments = createLanePayments({clientId: 'mcpc_na', clientSecret: 'mcps_test_na', resource: new URL('https://shop.na.example/mcp'), fetchImpl: mock.fetch});
    const err = await payments.as(CALLER).quote('q_open').checkout().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentNotAdmitted);
    expect(err).toMatchObject({status: 'refused', outcome: {errorCode: 'quote_not_frozen'}});
    expect(JSON.parse((err as PaymentNotAdmitted).result.content[0]!.text)).toMatchObject({error: 'quote_not_frozen'});
    expect(mock.calls.map((c) => c.rpc)).toEqual(['GetQuote']);
  });

  it('throws quote_not_frozen for a charge on a quote that is not frozen', async () => {
    const payments = lane((on) =>
      on.service(QuoteService, {getQuote: async (req) => ({outcome: {case: 'quote', value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD'})}})}),
    );
    await expect(payments.as(CALLER).quote('q_open').emitCharge({amountCents: 5})).rejects.toMatchObject({status: 'refused', outcome: {errorCode: 'quote_not_frozen'}});
  });

  it('throws for a refused charge and a refused pricing update on a client and on a handle', async () => {
    const payments = lane((on) => {
      on.service(BillingService, {emitCharge: refusal(RefusalCode.CHECKOUT_CLOSED)});
      on.service(CheckoutService, {updateCheckoutPricing: refusal(RefusalCode.CHECKOUT_CLOSED)});
      on.service(QuoteService, {getQuote: async (req) => ({outcome: {case: 'quote', value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD'})}})});
    });
    const merchant = payments.asMerchant();
    await expect(merchant.emitCharge({checkoutId: 'chk_1', lineItemId: 'p'})).rejects.toMatchObject({status: 'refused', outcome: {errorCode: 'checkout_closed'}});
    await expect(merchant.updatePricing({checkoutId: 'chk_1', expectedTotalCents: 10})).rejects.toBeInstanceOf(PaymentNotAdmitted);
    const handle = payments.as(CALLER).quote({checkoutId: 'chk_1'});
    await expect(handle.emitCharge({lineItemId: 'p'})).rejects.toBeInstanceOf(PaymentNotAdmitted);
    await expect(payments.as(CALLER).quote('q_open').updatePricing({expectedTotalCents: 10})).rejects.toMatchObject({
      status: 'refused',
      outcome: {errorCode: 'checkout_not_approved'},
    });
  });
});
