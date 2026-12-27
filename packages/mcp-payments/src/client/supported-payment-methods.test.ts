import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {
  ApprovalRequiredSchema,
  BillingService,
  CheckoutService,
  QuoteService,
  ReauthorizationRequiredSchema,
  type FreezeQuoteRequest,
} from '@getonlane/mcp-payments-proto/merchant/v1';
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
import {channelFor, processorClients} from '../transport/connect.js';
import {MerchantConfig} from './merchant.js';
import {emitSubscriptionRpc} from './subscriptions.js';
import {keySigner} from '../signer/signers.js';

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
    const prepare = async (acceptedWallets: readonly string[]) => {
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
      const cart = new CartMandate({...claims, cart_hash: await new CartMandate(claims).computedCartHash()});
      return create(SigningRequiredSchema, {
        checkoutId: 'chk_sig',
        mandates: [{kind: mandateKindCodec.toProto('cart'), jwtType: cart.jwtType, canonicalClaimsJson: new TextEncoder().encode(stableJson(cart.toJwtClaims()))}],
      });
    };
    const signing = (acceptedWallets: readonly string[]) => {
      const mock = laneMock((r) =>
        r.service(QuoteService, {
          freezeQuote: async (req) =>
            req.signedMandates.length > 0 ? frozenAnswer(req.quoteId, 'chk_sig') : {outcome: {case: 'signingRequired' as const, value: await prepare(acceptedWallets)}},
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

describe('handoff and reauthorization URL validation', () => {
  function openWithUrls(
    opts: {checkoutUrl?: string; wallets?: readonly WalletOption[]; provider?: Provider},
  ) {
    const checkoutUrl = opts.checkoutUrl ?? CHECKOUT_URL;
    const wallets = opts.wallets ?? [{...LANE_OPTION, checkout_url: checkoutUrl}];
    const mock = laneMock((r) =>
      r.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, 'chk_url'),
      }).service(CheckoutService, {
        openCheckout: async () => ({
          outcome: {
            case: 'approvalRequired' as const,
            value: create(
              ApprovalRequiredSchema,
              requiredFields({
                status: HandoffStatus.PaymentRequired,
                merchant_mcp_url: RESOURCE.href,
                tool: 'buy',
                checkout_id: 'chk_url',
                maximum_total_cents: 500,
                expected_total_cents: 500,
                currency: 'USD',
                accepted_processors: [{processor_client_id: (opts.provider ?? LANE_PROCESSOR).keys!.issuer, name: 'Proc'}],
                checkout_url: checkoutUrl,
                wallets: [...wallets],
                next_step: 'Approve payment.',
              }),
            ),
          },
        }),
      }),
      opts.provider ? new URL(opts.provider.baseUrl).origin : undefined,
    );
    const lane = createLanePayments({
      clientId: 'mcpc_urls',
      clientSecret: 'mcps_test_urls',
      resource: RESOURCE,
      ...(opts.provider ? {provider: opts.provider} : {}),
      fetchImpl: mock.fetch,
    });
    return async () => {
      const q = lane.as(CALLER).quote('q_url');
      await q.freeze({tool: 'buy', args: {}, lineItemId: 'p_1', price: price.fixed(500)});
      return q.checkout();
    };
  }

  it.each([
    ['javascript checkout_url', {checkoutUrl: 'javascript:alert(1)'}, /checkout_url must be an https URL/],
    ['plain http non-localhost checkout_url', {checkoutUrl: 'http://pay.getonlane.com/checkouts/chk.cap'}, /checkout_url must be an https URL/],
    ['credentials in checkout_url', {checkoutUrl: 'https://user:pass@pay.getonlane.com/checkouts/chk.cap'}, /checkout_url must be an https URL.*without credentials/],
    ['phishing checkout_url origin', {checkoutUrl: 'https://evil.example/checkouts/chk.cap'}, /checkout_url origin does not match/],
    ['javascript approval_url', {wallets: [LANE_OPTION, {...HOSTED_OPTION, approval_url: 'javascript:alert(1)'}]}, /approval_url must be an https URL/],
    ['plain http approval_url', {wallets: [LANE_OPTION, {...HOSTED_OPTION, approval_url: 'http://checkout.getonlane.com/ap2'}]}, /approval_url must be an https URL/],
    ['credentials in approval_url', {wallets: [LANE_OPTION, {...HOSTED_OPTION, approval_url: 'https://u:p@checkout.getonlane.com/ap2'}]}, /approval_url must be an https URL.*without credentials/],
    ['phishing approval_url origin', {wallets: [LANE_OPTION, {...HOSTED_OPTION, approval_url: 'https://evil.example/ap2'}]}, /approval_url origin does not match/],
    ['non-pay path on api.getonlane.com', {wallets: [LANE_OPTION, {...HOSTED_OPTION, approval_url: 'https://api.getonlane.com/other/page'}]}, /approval_url origin does not match/],
  ] as const)('rejects %s in handoff with WireError', async (_label, opts, pattern) => {
    const run = openWithUrls(opts);
    await expect(run()).rejects.toThrow(WireError);
    await expect(run()).rejects.toThrow(pattern);
  });

  it('accepts Lane custom payment screen URLs on LANE_PROCESSOR and rejects them on custom processors', async () => {
    const customScreen = {...HOSTED_OPTION, approval_url: 'https://api.getonlane.com/api/public/pay/acme-store?checkout_url=x'};
    await expect(openWithUrls({wallets: [LANE_OPTION, customScreen]})()).rejects.toMatchObject({outcome: {stage: 'handoff'}});

    const customProvider = defineProvider({
      id: 'partner',
      displayName: 'Partner Pay',
      role: 'ROLE_PROCESSOR',
      baseUrl: 'https://pay.partner.example',
      protocol: 'PROTOCOL_CONNECT',
      authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
      apiVersion: LANE_PROCESSOR.apiVersion,
      apiVersionHeader: LANE_PROCESSOR.apiVersionHeader,
      keys: {issuer: 'https://pay.partner.example/issuer', jwksUrl: 'https://pay.partner.example/jwks.json'},
      processor: {
        hostedCheckoutUrl: 'https://checkout.partner.example/ap2',
        hostedWallet: {issuer: 'https://checkout.partner.example', jwksUrl: 'https://pay.partner.example/hw.json'},
      },
    });
    const partnerCheckout = 'https://pay.partner.example/checkouts/chk.cap';
    await expect(
      openWithUrls({
        provider: customProvider,
        checkoutUrl: partnerCheckout,
        wallets: [{...HOSTED_OPTION, checkout_url: partnerCheckout, approval_url: 'https://api.getonlane.com/api/public/pay/acme-store'}],
      })(),
    ).rejects.toThrow(WireError);

    const localProvider = defineProvider({
      id: 'local',
      displayName: 'Local Pay',
      role: 'ROLE_PROCESSOR',
      baseUrl: 'http://localhost:4100',
      protocol: 'PROTOCOL_CONNECT',
      authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
      apiVersion: LANE_PROCESSOR.apiVersion,
      apiVersionHeader: LANE_PROCESSOR.apiVersionHeader,
      keys: {issuer: 'http://localhost:4100/issuer', jwksUrl: 'http://localhost:4100/jwks.json'},
      processor: {
        hostedCheckoutUrl: 'http://localhost:4101/ap2',
        hostedWallet: {issuer: 'http://localhost:4101', jwksUrl: 'http://localhost:4100/hw.json'},
      },
    });
    const localCheckout = 'http://localhost:4100/checkouts/chk.cap';
    await expect(
      openWithUrls({
        provider: localProvider,
        checkoutUrl: localCheckout,
        wallets: [{...HOSTED_OPTION, checkout_url: localCheckout, approval_url: 'http://localhost:4101/ap2?c=1'}],
      })(),
    ).rejects.toMatchObject({outcome: {stage: 'handoff'}});
  });

  it('rejects unsafe or off-origin URLs in updatePricing and emitSubscription reauthorization responses', async () => {
    const badCases = [
      {checkoutUrl: 'javascript:alert(1)', wallets: []},
      {checkoutUrl: 'http://evil.example/checkouts/chk.cap', wallets: []},
      {checkoutUrl: 'https://user:pass@pay.getonlane.com/checkouts/chk.cap', wallets: []},
      {checkoutUrl: 'https://evil.example/checkouts/chk.cap', wallets: []},
      {
        checkoutUrl: CHECKOUT_URL,
        wallets: [{walletId: 'hosted', name: 'Hosted', checkoutUrl: CHECKOUT_URL, approvalUrl: 'https://evil.example/ap2'}],
      },
    ];
    for (const c of badCases) {
      const mock = laneMock((r) =>
        r.service(CheckoutService, {
          updateCheckoutPricing: async () => ({
            outcome: {
              case: 'reauthorizationRequired' as const,
              value: create(ReauthorizationRequiredSchema, {
                checkoutId: 'chk_reauth',
                idempotencyKey: 'k_1',
                checkoutUrl: c.checkoutUrl,
                wallets: c.wallets,
              }),
            },
          }),
        }).service(BillingService, {
          emitCharge: async () => ({
            outcome: {
              case: 'reauthorizationRequired' as const,
              value: create(ReauthorizationRequiredSchema, {
                checkoutId: 'chk_reauth',
                idempotencyKey: 'c_1',
                checkoutUrl: c.checkoutUrl,
                wallets: c.wallets,
              }),
            },
          }),
          emitSubscription: async () => ({
            outcome: {
              case: 'reauthorizationRequired' as const,
              value: create(ReauthorizationRequiredSchema, {
                checkoutId: 'chk_reauth',
                idempotencyKey: 's_1',
                checkoutUrl: c.checkoutUrl,
                wallets: c.wallets,
              }),
            },
          }),
        }),
      );
      const lane = createLanePayments({clientId: 'mcpc_reauth', clientSecret: 'mcps_test_reauth', resource: RESOURCE, fetchImpl: mock.fetch});
      await expect(lane.as(CALLER).updatePricing({checkoutId: 'chk_reauth', expectedTotalCents: 900, idempotencyKey: 'k_1'})).rejects.toThrow(WireError);
      await expect(lane.as(CALLER).emitCharge({checkoutId: 'chk_reauth', amountCents: 900, idempotencyKey: 'c_1'})).rejects.toThrow(WireError);
      const subClient = {
        merchant: new MerchantConfig({resource: RESOURCE}),
        provider: LANE_PROCESSOR,
        supportedPaymentMethods: [LANE_WALLET, HOSTED_CARD_CHECKOUT] as readonly PaymentMethod[],
        rpc: processorClients(channelFor(LANE_PROCESSOR, {clientId: 'mcpc_reauth', clientSecret: 'mcps_test_reauth', fetchImpl: mock.fetch})),
        signer: keySigner(await generateLaneKeyPair(), new URL('https://shop.methods.example/.well-known/lane-sig-jwks.json')),
      };
      await expect(emitSubscriptionRpc({ok: true, client: subClient, actor: CALLER}, 'chk_reauth', 'plan', 's_1')).rejects.toThrow(WireError);
    }
  });
});
