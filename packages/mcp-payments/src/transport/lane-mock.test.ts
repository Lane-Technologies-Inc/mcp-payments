import {create, equals, type DescMethod} from '@bufbuild/protobuf';
import {createClient} from '@connectrpc/connect';
import {describe, expect, it} from 'vitest';
import {CheckoutService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {channelFor} from './connect.js';
import {LANE_PROCESSOR} from './providers.js';
import {LANE_SERVICES, laneMock} from '../../fixtures/lane-mock.fixture.js';

const unary = (m: DescMethod) => m.methodKind === 'unary';

describe('the Lane mock of the mcp_payments.merchant.v1 and mcp_payments.processor.v1 services', () => {
  it('derives the services from the descriptors', () => {
    expect(LANE_SERVICES.map((s) => s.typeName).sort()).toEqual([
      'mcp_payments.merchant.v1.BillingService',
      'mcp_payments.merchant.v1.CheckoutService',
      'mcp_payments.merchant.v1.DisputeService',
      'mcp_payments.merchant.v1.IdentityService',
      'mcp_payments.merchant.v1.LineItemService',
      'mcp_payments.merchant.v1.MandateSigningService',
      'mcp_payments.merchant.v1.QuoteService',
      'mcp_payments.processor.v1.BillingService',
      'mcp_payments.processor.v1.CheckoutService',
      'mcp_payments.processor.v1.DisputeService',
    ]);
    expect(LANE_SERVICES.flatMap((s) => s.methods).every(unary)).toBe(true);
  });

  it('answers every rpc with the empty message of its response, over the router transport and over fetch, and records each request', async () => {
    const mock = laneMock();
    const http = channelFor(LANE_PROCESSOR, {clientId: 'mcpc_mock', clientSecret: 'mcps_test_mock', fetchImpl: mock.fetch});
    for (const service of LANE_SERVICES) {
      for (const method of service.methods) {
        for (const transport of [mock.transport, http]) {
          const call = (createClient(service, transport) as unknown as Record<string, (req: object) => Promise<object>>)[method.localName]!;
          expect(equals(method.output, (await call(create(method.input))) as never, create(method.output))).toBe(true);
        }
      }
    }
    const rpcs = LANE_SERVICES.flatMap((s) => s.methods.map((m) => m.name));
    expect(mock.calls.map((c) => c.rpc)).toEqual(rpcs.flatMap((r) => [r, r]));
    expect(mock.sent.map((s) => new URL(s.url).pathname)).toEqual(LANE_SERVICES.flatMap((s) => s.methods.map((m) => `/${s.typeName}/${m.name}`)));
  });

  it('answers an rpc that a test overrides with the override, and keeps the default of the others', async () => {
    const mock = laneMock((r) => r.service(CheckoutService, {getCheckout: async () => ({outcome: {case: 'read', value: {}}})}));
    const checkouts = createClient(CheckoutService, mock.transport);
    expect((await checkouts.getCheckout({checkoutId: 'chk_1'})).outcome.case).toBe('read');
    expect((await checkouts.cancelCheckout({})).outcome.case).toBeUndefined();
    expect(mock.calls.map((c) => [c.rpc, c.request.checkoutId])).toEqual([['GetCheckout', 'chk_1'], ['CancelCheckout', '']]);
  });
});
