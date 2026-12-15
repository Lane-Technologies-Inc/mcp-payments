import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {API_VERSION} from '../definitions.js';
import {createLanePayments, defineProvider, FixedPrice, LANE_PROCESSOR, LANE_WALLET, type Provider} from '../index.js';
import {HandoffStatus} from '../definitions.js';
import {CheckoutService, PaymentRequiredSchema} from '@getonlane/mcp-payments-proto/processor/v1';
import {requiredFields} from '../checkout/handoff.js';
import {WireError} from '../lib/proto.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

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
  processor: {hostedCheckoutUrl: 'https://checkout.acme-pay.example/ap2', services: ['mcp_payments.processor.v1.CheckoutService']},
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
      r.service(CheckoutService, {
        requirePayment: async (req) => ({
          outcome: {
            case: 'paymentRequired' as const,
            value: create(
              PaymentRequiredSchema,
              requiredFields({
                status: HandoffStatus.PaymentRequired,
                merchant_mcp_url: RESOURCE.href,
                tool: req.tool,
                checkout_id: 'chk_acme_1',
                maximum_total_cents: 500,
                predicted_budget_cents: 500,
                currency: 'USD',
                accepted_processors: [{processor_client_id: ACME_PROCESSOR.keys!.issuer, name: 'Acme Pay'}],
                supported_payment_methods: [{method: 'wallet', name: 'Wallet', description: 'Approve', tool: tool(), arguments: {checkout_id: 'chk_acme_1'}}],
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

const pay = (lane: ReturnType<typeof createLanePayments>) =>
  lane.as(CALLER).startBillingSession({tool: 'buy_widget', sessionId: 'sess_acme', args: {sku: 'w1'}, lineItemId: 'p_1', price: new FixedPrice({amount_cents: 500})});

describe('a client of a processor and a wallet that are not Lane', () => {
  it('calls only that processor with its version header, advertises its issuer, and accepts a handoff to that wallet', async () => {
    let tool = ACME_TOOL;
    const {mock, elsewhere, fetchImpl} = acmeProcessor(() => tool);
    const lane = createLanePayments({
      headers: {authorization: `Bearer ${KEY}`},
      resource: RESOURCE,
      provider: ACME_PROCESSOR,
      wallets: [ACME_WALLET],
      fetchImpl,
    });

    const handoff = await pay(lane);
    if (handoff.paid || handoff.stage !== 'handoff') throw new Error('expected the handoff');
    expect(handoff.handoff.supported_payment_methods).toMatchObject([{method: 'wallet', tool: ACME_TOOL}]);
    expect(elsewhere).toEqual([]);
    expect(mock.sent.map((s) => new URL(s.url).origin)).toEqual(['https://api.acme-pay.example']);
    expect([mock.sent[0]!.headers.get('acme-pay-version'), mock.sent[0]!.headers.get('authorization')]).toEqual([API_VERSION, `Bearer ${KEY}`]);
    expect(lane.capability()).toMatchObject({accepted_processors: ['https://acme-pay.example/processor'], hosted_checkout_supported: true});

    tool = LANE_TOOL;
    const refused = await pay(lane).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(WireError);
    expect((refused as Error).message).toMatch(/supported_payment_methods\[0\]\.wallet\.tool/);
    expect((refused as Error).message).not.toContain(LANE_TOOL);
  });

  it('accepts only the Lane wallet when the config names no wallets', async () => {
    let tool = LANE_TOOL;
    const {fetchImpl} = acmeProcessor(() => tool);
    const lane = createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_PROCESSOR, fetchImpl});
    expect(await pay(lane)).toMatchObject({paid: false, stage: 'handoff'});
    tool = ACME_TOOL;
    await expect(pay(lane)).rejects.toThrow(WireError);
    expect(createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_PROCESSOR, wallets: [], fetchImpl})).toBeDefined();
  });

  it.each([
    ['wallets[0].role', [ACME_PROCESSOR]],
    ['wallets[1].wallet.approval_mcp_tool', [ACME_WALLET, {...ACME_WALLET, id: 'other', wallet: {approvalMcpTool: ' '}}]],
    ['wallets[1].wallet.approval_mcp_tool', [ACME_WALLET, {...ACME_WALLET, id: 'other'}]],
    ['wallets[0].keys', [{...ACME_WALLET, keys: undefined}]],
  ] as const)('refuses a wallets entry it cannot use with a TypeError that names %s', (field, wallets) => {
    const make = () =>
      createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_PROCESSOR, wallets: wallets as readonly Provider[]});
    expect(make).toThrow(TypeError);
    expect(make).toThrow(field);
  });

  it('refuses a provider entry whose role is not processor, naming the field', () => {
    expect(() => createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: ACME_WALLET})).toThrow(/provider\.role/);
    expect(() => createLanePayments({headers: {authorization: `Bearer ${KEY}`}, resource: RESOURCE, provider: {...LANE_PROCESSOR, keys: undefined}})).toThrow(/provider\.keys/);
  });
});
