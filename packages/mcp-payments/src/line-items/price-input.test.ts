import {create} from '@bufbuild/protobuf';
import {QuoteSchema, QuoteService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {describe, expect, expectTypeOf, it} from 'vitest';
import {createLanePayments, price, type LineItemInput, type LineItemPrice} from '../index.js';
import * as root from '../index.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

describe('one price form: integer cents for a fixed price, a price builder for every other price', () => {
  it('exports no price class constructor from the root', () => {
    expect(['FixedPrice', 'VariablePrice', 'RecurringPrice', 'DiscountPrice'].filter((n) => n in root)).toEqual([]);
  });

  it('types a line item price as integer cents or a builder result', () => {
    expectTypeOf<LineItemInput['price']>().toEqualTypeOf<number | LineItemPrice | undefined>();
    expectTypeOf(price.variable('per task', {maxCentsPerCharge: 1_000_000})).toMatchTypeOf<LineItemPrice>();
  });

  it('sends integer cents as the fixed price of the whole line, whatever its quantity', async () => {
    const sent: Array<{case?: string; amountCents?: bigint; quantity?: number}> = [];
    const mock = laneMock((on) =>
      on.service(QuoteService, {
        addQuoteLine: async (req) => {
          sent.push({
            case: req.price?.type.case,
            amountCents: req.price?.type.case === 'fixed' ? req.price.type.value.amountCents : undefined,
            quantity: req.quantity,
          });
          return {outcome: {case: 'quote', value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD'})}};
        },
      }),
    );
    const lane = createLanePayments({clientId: 'mcpc_p', clientSecret: 'mcps_test_p', resource: new URL('https://shop.price.example/mcp'), fetchImpl: mock.fetch});
    const quote = lane.as({sub: 'usr_p', clientResource: 'https://agent.example/mcp'}).quote('q_price');
    await quote.add({id: 'seat', title: 'Seat', quantity: 3, price: 500});
    await quote.add({id: 'seat_b', title: 'Seat', price: price.fixed(700)});
    expect(sent).toEqual([
      {case: 'fixed', amountCents: 500n, quantity: 3},
      {case: 'fixed', amountCents: 700n, quantity: undefined},
    ]);
  });

  it('refuses cents that are not a non-negative integer', async () => {
    const lane = createLanePayments({clientId: 'mcpc_p', clientSecret: 'mcps_test_p', resource: new URL('https://shop.price.example/mcp'), fetchImpl: laneMock(() => {}).fetch});
    const quote = lane.as({sub: 'usr_p', clientResource: 'https://agent.example/mcp'}).quote('q_price');
    await expect(quote.add({id: 'seat', title: 'Seat', price: 1.5})).rejects.toThrow(RangeError);
    await expect(quote.add({id: 'seat', title: 'Seat', price: -1})).rejects.toThrow(RangeError);
  });
});
