import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {ApprovalRequiredSchema, CheckoutService, QuoteService, type FreezeQuoteRequest} from '@getonlane/mcp-payments-proto/merchant/v1';
import {requiredFields, type WalletOption} from '../checkout/handoff.js';
import {HandoffStatus} from '../definitions.js';
import {createLanePayments, price, type LanePaymentsConfig} from '../index.js';
import {WireError} from '../lib/proto.js';
import {defineProvider, HOSTED_CARD_CHECKOUT, LANE_PROCESSOR, LANE_WALLET, type PaymentMethod, type Provider} from '../providers.js';
import {frozenAnswer, laneMock} from '../../fixtures/lane-mock.fixture.js';
import {SigningRequiredSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {CartMandate} from '../mandates/cart-mandate.js';
import {FixedPrice} from '../line-items/prices.js';
import {stableJson} from '../lib/json.js';
import {mandateKindCodec} from '../lib/proto.js';
import {generateLaneKeyPair} from '../signing.js';
import {templateProcessor} from '../../fixtures/template-processor.fixture.js';

const RESOURCE = new URL('https://shop.methods.example/mcp');
const CALLER = {sub: 'buyer_methods', clientResource: 'https://agent.example/client'};
const CHECKOUT_URL = 'https://pay.getonlane.com/checkouts/chk_m.cap';
const LANE_ISSUER = LANE_WALLET.keys!.issuer;
const ACME = defineProvider({
  id: 'acme',
  displayName: 'Acme Wallet',
  role: 'ROLE_WALLET',
  keys: {issuer: 'https://wallet.acme.example', jwksUrl: 'https://wallet.acme.example/jwks.json'},
  wallet: {approvalMcpTool: 'acme_wallet.approve_checkout'},
});
const LANE_OPTION: WalletOption = {wallet_id: 'lane', name: 'Lane Wallet', checkout_url: CHECKOUT_URL, tool: LANE_WALLET.wallet!.approvalMcpTool};
const HOSTED_OPTION: WalletOption = {wallet_id: 'hosted', name: 'Hosted Card Checkout', checkout_url: CHECKOUT_URL, approval_url: 'https://checkout.getonlane.com/ap2?c=1'};

function merchant(config: Pick<LanePaymentsConfig, 'supportedPaymentMethods' | 'provider'> = {}, handoff: readonly WalletOption[] = [LANE_OPTION]) {
  const freezes: FreezeQuoteRequest[] = [];
  const mock = laneMock((r) =>
    r.service(QuoteService, {
      freezeQuote: async (req) => {
        freezes.push(req);
        return frozenAnswer(req.quoteId, 'chk_m');
      },
    }).service(CheckoutService, {
      openCheckout: async (req) => ({
        outcome: {
          case: 'approvalRequired' as const,
          value: create(
            ApprovalRequiredSchema,
            requiredFields({
              status: HandoffStatus.PaymentRequired,
              merchant_mcp_url: RESOURCE.href,
              tool: req.toolBinding?.tool ?? '',
              checkout_id: 'chk_m',
              maximum_total_cents: 500,
              expected_total_cents: 500,
              currency: 'USD',
              accepted_processors: [{processor_client_id: LANE_PROCESSOR.keys!.issuer, name: 'Lane Pay'}],
              checkout_url: CHECKOUT_URL,
              wallets: [...handoff],
              next_step: 'Approve payment.',
            }),
          ),
        },
      }),
    }),
  );
  const lane = createLanePayments<{caller: typeof CALLER}>({
    clientId: 'mcpc_methods',
    clientSecret: 'mcps_test_methods',
    resource: RESOURCE,
    fetchImpl: mock.fetch,
    resolveCaller: (x) => x.caller,
    ...config,
  });
  return {lane, freezes};
}

const freeze = (lane: ReturnType<typeof merchant>['lane'], methods?: readonly PaymentMethod[]) =>
  lane.as(CALLER).quote('q_methods').freeze({tool: 'buy', args: {}, lineItemId: 'p_1', price: price.fixed(500), ...(methods ? {supportedPaymentMethods: methods} : {})});

const sent = (r: FreezeQuoteRequest) => ({wallets: r.supportedPaymentMethods?.wallets, hostedCard: r.supportedPaymentMethods?.hostedCard});

describe('the supported payment methods of createLanePayments', () => {
  it("signs Lane's methods, the Lane Wallet and the hosted card checkout, into every cart when the config names none", async () => {
    const {lane, freezes} = merchant();
    await freeze(lane);
    expect(sent(freezes[0]!)).toEqual({wallets: [LANE_ISSUER], hostedCard: true});
  });

  it('sends only the methods that the merchant lists: one wallet, or another wallet with the hosted card checkout', async () => {
    const walletOnly = merchant({supportedPaymentMethods: [LANE_WALLET]});
    await freeze(walletOnly.lane);
    expect(sent(walletOnly.freezes[0]!)).toEqual({wallets: [LANE_ISSUER], hostedCard: false});
    const acme = merchant({supportedPaymentMethods: [HOSTED_CARD_CHECKOUT, ACME]});
    await freeze(acme.lane);
    expect(sent(acme.freezes[0]!)).toEqual({wallets: [ACME.keys!.issuer], hostedCard: true});
  });

  it('leaves the hosted card checkout out of the default of a processor that hosts none, and refuses it when listed', async () => {
    const {processor: _hosted, ...bare} = LANE_PROCESSOR;
    const provider = {...bare, processor: {...LANE_PROCESSOR.processor!, hostedWallet: undefined}} as Provider;
    const {lane, freezes} = merchant({provider});
    await freeze(lane);
    expect(sent(freezes[0]!)).toEqual({wallets: [LANE_ISSUER], hostedCard: false});
    expect(() => merchant({provider, supportedPaymentMethods: [LANE_WALLET, HOSTED_CARD_CHECKOUT]})).toThrow(/supportedPaymentMethods\[1\].*hosts no card checkout/);
  });

  it('narrows the methods of one freeze or one paid tool, and refuses a method that the merchant does not list', async () => {
    const {lane, freezes} = merchant();
    await freeze(lane, [LANE_WALLET]);
    expect(sent(freezes[0]!)).toEqual({wallets: [LANE_ISSUER], hostedCard: false});
    const tool = lane.paidTool({name: 'card_only', description: 'Pays by card only.', price: 500, supportedPaymentMethods: [HOSTED_CARD_CHECKOUT]}, async () => 'done');
    await tool({}, {caller: CALLER});
    expect(sent(freezes[1]!)).toEqual({wallets: [], hostedCard: true});
    const narrow = merchant({supportedPaymentMethods: [LANE_WALLET]});
    await expect(freeze(narrow.lane, [HOSTED_CARD_CHECKOUT])).rejects.toThrow(/supportedPaymentMethods\[0\] is not a payment method of this merchant/);
    expect(() => narrow.lane.paidTool({name: 'acme', description: 'x', price: 500, supportedPaymentMethods: [ACME]}, async () => 'x')).toThrow(TypeError);
    expect(narrow.freezes).toEqual([]);
  });

  it.each([
    ['an empty list', [], /supportedPaymentMethods needs at least one payment method/],
    ['a value that is not a list', LANE_WALLET, /supportedPaymentMethods as a list/],
    ['an unknown value', ['card'], /supportedPaymentMethods\[0\] is neither HOSTED_CARD_CHECKOUT nor a wallet entry/],
    ['a processor entry', [LANE_PROCESSOR], /supportedPaymentMethods\[0\]\.role/],
    ['a repeated wallet', [LANE_WALLET, LANE_WALLET], /supportedPaymentMethods\[1\] repeats/],
    ['a repeated hosted card checkout', [HOSTED_CARD_CHECKOUT, HOSTED_CARD_CHECKOUT], /supportedPaymentMethods\[1\] repeats/],
    ['a wallet that repeats the tool of another', [LANE_WALLET, {...ACME, wallet: {...ACME.wallet!, approvalMcpTool: LANE_WALLET.wallet!.approvalMcpTool}}], /supportedPaymentMethods\[1\] repeats/],
  ] as const)('refuses %s with a TypeError that names the entry', (_what, methods, message) => {
    expect(() => merchant({supportedPaymentMethods: methods as unknown as readonly PaymentMethod[]})).toThrow(TypeError);
    expect(() => merchant({supportedPaymentMethods: methods as unknown as readonly PaymentMethod[]})).toThrow(message);
  });

  it('refuses a handoff that offers a method the merchant does not list', async () => {
    const checkout = async (m: ReturnType<typeof merchant>) => {
      const quote = m.lane.as(CALLER).quote('q_methods');
      await quote.freeze({tool: 'buy', args: {}, lineItemId: 'p_1', price: price.fixed(500)});
      return quote.checkout();
    };
    const hosted = checkout(merchant({supportedPaymentMethods: [LANE_WALLET]}, [LANE_OPTION, HOSTED_OPTION]));
    await expect(hosted).rejects.toThrow(WireError);
    await expect(hosted).rejects.toThrow(/wallets\[1\]\.approval_url/);
    await expect(checkout(merchant({supportedPaymentMethods: [ACME, HOSTED_CARD_CHECKOUT]}, [LANE_OPTION]))).rejects.toThrow(/wallets\[0\]\.tool/);
    await expect(checkout(merchant({}, [LANE_OPTION, HOSTED_OPTION]))).rejects.toMatchObject({outcome: {stage: 'handoff'}});
  });

  it('signs, under client signing, only a cart whose accepted wallets are payment methods of the merchant', async () => {
    const signingKeys = await generateLaneKeyPair();
    const prepare = (acceptedWallets: readonly string[]) => {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: RESOURCE.href,
        sub: CALLER.sub,
        jti: 'chk_sig',
        iat: now,
        exp: now + 900,
        checkout_id: 'chk_sig',
        cart_hash: `sha256:${'0'.repeat(64)}`,
        currency: 'USD' as const,
        maximum_total_cents: 500,
        expected_total_cents: 500,
        line_items: [{id: 'p_1', version: 1, title: 'p_1', quantity: 1, price: new FixedPrice({amount_cents: 500})}],
        tool_call: {tool_name: 'buy', args_hash: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'},
        accepted_processors: [LANE_PROCESSOR.keys!.issuer],
        accepted_wallets: [...acceptedWallets],
      };
      const cart = new CartMandate({...claims, cart_hash: new CartMandate(claims).computedCartHash()});
      return create(SigningRequiredSchema, {
        checkoutId: 'chk_sig',
        mandates: [{kind: mandateKindCodec.toProto('cart'), jwtType: cart.jwtType, canonicalClaimsJson: new TextEncoder().encode(stableJson(cart.toJwtClaims()))}],
      });
    };
    const signing = (acceptedWallets: readonly string[]) => {
      const mock = laneMock((r) =>
        r.service(QuoteService, {
          freezeQuote: async (req) =>
            req.signedMandates.length > 0 ? frozenAnswer(req.quoteId, 'chk_sig') : {outcome: {case: 'signingRequired' as const, value: prepare(acceptedWallets)}},
        }),
      );
      const lane = createLanePayments({clientId: 'mcpc_methods', clientSecret: 'mcps_test_methods', resource: RESOURCE, fetchImpl: mock.fetch, signingKeys, supportedPaymentMethods: [LANE_WALLET]});
      return lane.as(CALLER).quote('q_sig').freeze({tool: 'buy', args: {}, lineItemId: 'p_1', price: price.fixed(500)});
    };
    await expect(signing([LANE_ISSUER])).resolves.toMatchObject({checkoutId: 'chk_sig'});
    await expect(signing([LANE_ISSUER, LANE_PROCESSOR.processor!.hostedWallet!.issuer])).rejects.toThrow(/accepted_wallets does not match/);
  });

  it('runs on the template processor: it signs the supported methods into the cart, offers only them, and approves only from them', async () => {
    const tp = await templateProcessor(RESOURCE);
    const hostedIssuer = LANE_PROCESSOR.processor!.hostedWallet!.issuer;
    const pay = (supportedPaymentMethods: readonly PaymentMethod[], quoteId: string) =>
      createLanePayments({clientId: 'mcpc_methods', clientSecret: 'mcps_test_methods', resource: RESOURCE, fetchImpl: tp.fetchImpl, supportedPaymentMethods})
        .as(CALLER)
        .quote(quoteId);
    const walletOnly = pay([LANE_WALLET], 'q_tp_wallet');
    const frozen = await walletOnly.freeze({tool: 'buy', args: {}, price: price.fixed(500)});
    expect(tp.checkouts.get(frozen.checkoutId)!.cart.accepted_wallets).toEqual([LANE_ISSUER]);
    await expect(walletOnly.checkout()).rejects.toMatchObject({outcome: {handoff: {wallets: [LANE_OPTION_OF(frozen.checkoutId)]}}});
    await expect(tp.approve(frozen.checkoutId, undefined, hostedIssuer)).rejects.toThrow(/wallet_not_accepted/);
    await tp.approve(frozen.checkoutId);
    await expect(walletOnly.checkout()).resolves.toMatchObject({checkoutId: frozen.checkoutId});
    const both = pay([LANE_WALLET, HOSTED_CARD_CHECKOUT], 'q_tp_both');
    const card = await both.freeze({tool: 'buy', args: {}, price: price.fixed(500)});
    expect(tp.checkouts.get(card.checkoutId)!.cart.accepted_wallets).toEqual([LANE_ISSUER, hostedIssuer]);
    await tp.approve(card.checkoutId, undefined, hostedIssuer);
  });
});

const LANE_OPTION_OF = (checkoutId: string) => ({...LANE_OPTION, checkout_url: `https://pay.getonlane.com/checkouts/${checkoutId}.cap`});
