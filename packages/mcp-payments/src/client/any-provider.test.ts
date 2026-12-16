import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {API_VERSION} from '../definitions.js';
import {createLanePayments} from '../index.js';
import {FixedPrice} from '../line-items/prices.js';
import {defineProvider, LANE_PROCESSOR, LANE_WALLET, type Provider} from '../providers.js';
import {HandoffStatus} from '../definitions.js';
import {ApprovalRequiredSchema, CheckoutService, QuoteService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {requiredFields} from '../checkout/handoff.js';
import {WireError} from '../lib/proto.js';
import {frozenAnswer, laneMock} from '../../fixtures/lane-mock.fixture.js';
import {failureOf, handoffOf} from '../../fixtures/not-admitted.fixture.js';

const ACME_PROCESSOR = defineProvider({
  id: 'acme',
  displayName: 'Acme Pay',
  role: 'ROLE_PROCESSOR',
  baseUrl: 'https://api.acme-pay.example',
  protocol: 'PROTOCOL_CONNECT',
  authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
  apiVersion: API_VERSION,
  apiVersionHeader: 'acme-pay-version',
  keys: {issuer: 'https://acme-pay.example/processor', jwksUrl: 'https://acme-pay.example/keys.json'},
  processor: {hostedCheckoutUrl: 'https://checkout.acme-pay.example/ap2', services: ['mcp_payments.merchant.v1.QuoteService', 'mcp_payments.merchant.v1.CheckoutService']},
});

const ACME_WALLET = defineProvider({
  id: 'acme',
  displayName: 'Acme Wallet',
  role: 'ROLE_WALLET',
  protocol: 'PROTOCOL_CONNECT',
  authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
  apiVersion: API_VERSION,
  apiVersionHeader: 'acme-pay-version',
  keys: {issuer: 'https://wallet.acme-pay.example', jwksUrl: 'https://wallet.acme-pay.example/keys.json'},
  wallet: {approvalMcpTool: 'acme_wallet.approve_checkout'},
});

const RESOURCE = new URL('https://shop.any-provider.example/mcp');
const CALLER = {sub: 'buyer_any_1', clientResource: 'https://agent.example/client'};
const KEY = 'sk_test_acme';
const ACME_TOOL = ACME_WALLET.wallet!.approvalMcpTool;
const LANE_TOOL = LANE_WALLET.wallet!.approvalMcpTool;

function acmeProcessor(tool: () => string) {
  const elsewhere: string[] = [];
  const mock = laneMock(
    (r) =>
      r.service(QuoteService, {freezeQuote: async (req) => frozenAnswer(req.quoteId, 'chk_acme_1')}).service(CheckoutService, {
        openCheckout: async (req) => ({
          outcome: {
            case: 'approvalRequired' as const,
            value: create(
              ApprovalRequiredSchema,
              requiredFields({
                status: HandoffStatus.PaymentRequired,
                merchant_mcp_url: RESOURCE.href,
                tool: req.toolBinding?.tool ?? '',
                checkout_id: 'chk_acme_1',
                maximum_total_cents: 500,
                expected_total_cents: 500,
                currency: 'USD',
                accepted_processors: [{processor_client_id: ACME_PROCESSOR.keys!.issuer, name: 'Acme Pay'}],
                checkout_url: 'https://api.acme-pay.example/checkouts/chk_acme_1.cap',
                wallets: [{wallet_id: 'acme', name: 'Wallet', checkout_url: 'https://api.acme-pay.example/checkouts/chk_acme_1.cap', tool: tool()}],
                next_step: 'Approve payment.',
              }),
            ),
          },
        }),
      }),
    new URL(ACME_PROCESSOR.baseUrl).origin,
  );
  const fetchImpl = mock.fetchOr((async (input: string | URL | Request) => {
    elsewhere.push(String(input instanceof Request ? input.url : input));
    return new Response('no route', {status: 404});
  }) as typeof fetch);
  return {mock, elsewhere, fetchImpl};
}

const pay = async (lane: ReturnType<typeof createLanePayments>) => {
  const quote = lane.as(CALLER).quote('sess_acme');
  await quote.freeze({tool: 'buy_widget', args: {sku: 'w1'}, lineItemId: 'p_1', price: new FixedPrice({amount_cents: 500})});
  return quote.checkout();
};

describe('a client of a processor and a wallet that are not Lane', () => {
  it('calls only that processor with its version header, advertises its issuer, and accepts a handoff to that wallet', async () => {
    let tool = ACME_TOOL;
    const {mock, elsewhere, fetchImpl} = acmeProcessor(() => tool);
    const lane = createLanePayments({
      headers: {authorization: `Bearer ${KEY}`},
      resource: RESOURCE,
      provider: ACME_PROCESSOR,
      supportedPaymentMethods: [ACME_WALLET],
      fetchImpl,
    });

    const handoff = await handoffOf(pay(lane));
    expect(handoff.handoff.wallets).toMatchObject([{tool: ACME_TOOL}]);
    expect(elsewhere).toEqual([]);
    expect(mock.sent.map((s) => new URL(s.url).origin)).toEqual(['https://api.acme-pay.example', 'https://api.acme-pay.example']);
    expect([mock.sent[0]!.headers.get('acme-pay-version'), mock.sent[0]!.headers.get('authorization')]).toEqual([API_VERSION, `Bearer ${KEY}`]);
    expect(lane.capability()).toMatchObject({accepted_processors: ['https://acme-pay.example/processor'], hosted_checkout_supported: true});

    tool = LANE_TOOL;
    const refused = await pay(lane).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(WireError);
    expect((refused as Error).message).toMatch(/wallets\[0\]\.tool/);
    expect((refused as Error).message).not.toContain(LANE_TOOL);
  });

  it('accepts only the Lane wallet when the config names no payment methods and the processor hosts no card checkout', async () => {
    let tool = LANE_TOOL;
    const {fetchImpl} = acmeProcessor(() => tool);
    const lane = createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_PROCESSOR, fetchImpl});
    expect(await failureOf(pay(lane))).toMatchObject({paid: false, stage: 'handoff'});
    tool = ACME_TOOL;
    await expect(pay(lane)).rejects.toThrow(WireError);
    expect(() => createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_PROCESSOR, supportedPaymentMethods: [], fetchImpl})).toThrow(TypeError);
  });

  it.each([
    ['supportedPaymentMethods[0].role', [ACME_PROCESSOR]],
    ['supportedPaymentMethods[1].wallet.approval_mcp_tool', [ACME_WALLET, {...ACME_WALLET, id: 'other', keys: {...ACME_WALLET.keys!, issuer: 'https://other.example'}, wallet: {approvalMcpTool: ' '}}]],
    ['supportedPaymentMethods[1] repeats', [ACME_WALLET, {...ACME_WALLET, id: 'other'}]],
    ['supportedPaymentMethods[0].keys', [{...ACME_WALLET, keys: undefined}]],
  ] as const)('refuses a payment method it cannot use with a TypeError that names %s', (field, wallets) => {
    const make = () =>
      createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_PROCESSOR, supportedPaymentMethods: wallets as readonly Provider[]});
    expect(make).toThrow(TypeError);
    expect(make).toThrow(field);
  });

  it('refuses a provider entry whose role is not processor, naming the field', () => {
    expect(() => createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_WALLET})).toThrow(/provider\.role/);
    expect(() => createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: {...LANE_PROCESSOR, keys: undefined}})).toThrow(/provider\.keys/);
  });
});
