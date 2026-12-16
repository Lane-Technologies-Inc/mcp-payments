import {create} from '@bufbuild/protobuf';
import {createClient} from '@connectrpc/connect';
import {SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {AuthScheme, ProcessorDetailsSchema, RefusalCode} from '@getonlane/mcp-payments-proto';
import {QuoteService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {AttributionStatus, DisputeEvidenceStatus, DisputeService} from '@getonlane/mcp-payments-proto/processor/v1';
import {CheckoutService as WalletCheckoutService, type Checkout} from '@getonlane/mcp-payments-proto/wallet/v1';
import {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_SERVICES,
  listConformanceChecks,
  listWalletConformanceChecks,
  runConformance,
  runServiceConformance,
  runWalletConformance,
  type WalletEnvironment,
  type WalletUnderTest,
} from './conformance.js';
import {LANE_PROCESSOR, LANE_WALLET, type Provider} from './providers.js';
import {generateLaneKeyPair, type LaneKeyPair} from './signing.js';
import {laneMock} from '../fixtures/lane-mock.fixture.js';

const CLIENT_ID = 'mcpc_conformance';
const CLIENT_SECRET = 'mcps_test_conformance';
const CREDS = {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET};
const declaring = (services: readonly string[]): Provider => ({
  ...LANE_PROCESSOR,
  processor: create(ProcessorDetailsSchema, {...LANE_PROCESSOR.processor, services: [...services]}),
});
const PAID = ['mcp_payments.merchant.v1.QuoteService', 'mcp_payments.merchant.v1.CheckoutService', 'mcp_payments.merchant.v1.BillingService'];

describe('runConformance and runServiceConformance', () => {
  it('lists the checks of the processor suite and filters them by service or domain', () => {
    expect(CONFORMANCE_DOMAINS).toEqual(['merchant', 'payment_processor']);
    expect(CONFORMANCE_SERVICES).toHaveLength(10);
    expect(listConformanceChecks()).toHaveLength(20);
    expect(listConformanceChecks().find((c) => c.name === 'wallet_service.supported_payment_methods')).toMatchObject({domain: 'merchant', services: PAID});
    expect(listConformanceChecks().filter((c) => c.raw).map((c) => c.name)).toEqual([
      'rpcs.processor.CheckoutService',
      'rpcs.processor.BillingService',
      'rpcs.processor.DisputeService',
      'processor.session_round_trip',
      'processor.cart_immutability',
    ]);
    expect(listConformanceChecks({services: ['LineItemService']}).map((c) => c.name)).toEqual(['unauthenticated', 'line_items.round_trip']);
    expect(listConformanceChecks({services: ['mcp_payments.processor.v1.CheckoutService']}).map((c) => c.name)).toEqual([
      'unauthenticated',
      'rpcs.processor.CheckoutService',
      'processor.session_round_trip',
      'processor.cart_immutability',
    ]);
    expect(listConformanceChecks({domain: 'payment_processor'}).every((c) => c.name === 'unauthenticated' || c.raw)).toBe(true);
    expect(() => listConformanceChecks({services: ['WalletService']})).toThrow(RangeError);
    expect(() => listConformanceChecks({domain: 'bogus' as never})).toThrow(RangeError);
  });

  it('reports every check of a service that the provider does not declare as unsupported, and calls nothing', async () => {
    const mock = laneMock();
    const report = await runConformance(declaring([]), {...CREDS, fetchImpl: mock.fetch});
    expect(report.map((c) => c.status)).toEqual(Array(report.length).fill('unsupported'));
    expect(report.map((c) => c.name)).toEqual(listConformanceChecks().map((c) => c.name));
    expect(mock.calls).toEqual([]);
  });

  it('reports the checks that play the wallet as unsupported without wallet and walletKey, and calls nothing for them', async () => {
    const mock = laneMock();
    const report = await runConformance(declaring(PAID), {...CREDS, fetchImpl: mock.fetch, services: ['QuoteService', 'CheckoutService', 'BillingService']});
    const wallet = report.filter((c) => c.name !== 'unauthenticated' && c.name !== 'quote.round_trip');
    expect(wallet.map((c) => c.status)).toEqual(Array(wallet.length).fill('unsupported'));
    expect(wallet.find((c) => c.name === 'paid_tool.fixed')?.detail).toBe('no wallet and walletKey: the suite cannot play the wallet');
    expect(wallet.find((c) => c.name === 'wallet_service.reauthorization_webhook')?.detail).toMatch(/^no walletWebhook/);
    expect(mock.calls.map((c) => c.rpc).every((rpc) => rpc === 'GetQuote' || rpc === 'AddQuoteLine' || rpc === 'RemoveQuoteLine' || rpc === 'ClearQuote')).toBe(true);
  });

  it('fails a declared QuoteService whose rpcs answer no outcome, and a processor that serves a refused key', async () => {
    const mock = laneMock();
    const report = await runConformance(declaring([QuoteService.typeName]), {...CREDS, fetchImpl: mock.fetch});
    const byName = Object.fromEntries(report.map((c) => [c.name, c]));
    expect(byName['unauthenticated']).toMatchObject({status: 'failed'});
    expect(byName['unauthenticated']?.detail).toMatch(/^quote\.items with a refused credential answered .+, not unauthenticated$/);
    expect(byName['quote.round_trip']?.status).toBe('failed');
    expect(byName['line_items.round_trip']?.status).toBe('unsupported');
  });

  it('reports the credential check as unsupported for a provider that authenticates no call', async () => {
    const report = await runConformance({...declaring([]), authScheme: AuthScheme.NONE}, {fetchImpl: laneMock().fetch});
    expect(report.find((c) => c.name === 'unauthenticated')).toEqual({name: 'unauthenticated', status: 'unsupported', detail: 'the provider authenticates no call'});
  });

  it('verifies a standalone processor DisputeService implementation using runServiceConformance without a provider.json', async () => {
    const mock = laneMock((router) => {
      router.service(DisputeService, {
        submitDisputeEvidence: async (req) =>
          req.disputeId
            ? {outcome: {case: 'receipt' as const, value: {disputeId: req.disputeId, status: DisputeEvidenceStatus.SUBMITTED, attributionStatus: AttributionStatus.UNVERIFIED}}}
            : {outcome: {case: 'refusal' as const, value: {code: RefusalCode.INVALID_REQUEST, message: 'dispute_id required'}}},
        acceptDispute: async () => ({outcome: {case: 'refusal' as const, value: {code: RefusalCode.NOT_FOUND, message: 'unknown dispute'}}}),
      });
    }, 'http://127.0.0.1:3010');

    const report = await runServiceConformance({
      baseUrl: 'http://127.0.0.1:3010',
      services: ['mcp_payments.processor.v1.DisputeService'],
      fetchImpl: mock.fetch,
    });
    expect(report.ok).toBe(true);
    expect(report.services).toEqual([DisputeService.typeName]);
    expect(report.checks).toEqual([
      {name: 'unauthenticated', status: 'unsupported', detail: 'the provider authenticates no call'},
      {name: 'rpcs.processor.DisputeService', status: 'passed'},
    ]);
    await expect(runServiceConformance({services: ['mcp_payments.processor.v1.DisputeService']})).rejects.toThrow(TypeError);
  });

  it('refuses a resource that is not a URL', async () => {
    await expect(runConformance(declaring([]), {...CREDS, resource: 'https://not-a-url.example/mcp' as unknown as URL})).rejects.toThrow(TypeError);
  });
});

type Behavior = {budgetCents?: (shown: Checkout) => number; ignoreTamper?: boolean; webhook?: boolean; nameTopUp?: boolean; signDecline?: boolean};

async function testWallet(key: LaneKeyPair, issuer: string, b: Behavior = {}): Promise<WalletUnderTest> {
  const sign = async (shown: Checkout) => {
    const cart = shown.cartMandate as {iss: string; sub: string};
    return new SignJWT({
      vct: 'mandate.payment.open.1',
      sub: cart.sub,
      checkout_id: shown.checkoutId,
      environment: shown.environment,
      ...(shown.topUp && b.nameTopUp !== false ? {reauthorization_id: shown.topUp.reauthorizationId} : {}),
      constraints: {
        'payment.budget': {max: b.budgetCents ? b.budgetCents(shown) : Number(shown.topUp?.requestedBudgetCents ?? shown.maximumTotalCents), currency: 'USD'},
        'payment.allowed_payees': {allowed: [cart.iss]},
        'payment.reference': {conditional_transaction_id: shown.cartHash},
      },
    })
      .setProtectedHeader({alg: 'ES256', kid: key.kid, typ: 'ap2+payment+jwt'})
      .setIssuer(issuer)
      .setAudience(shown.processor)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(key.privateKey);
  };
  const approve = async (checkoutUrl: string, env: WalletEnvironment) => {
    const client = createClient(WalletCheckoutService, env.transportFor(checkoutUrl));
    const res = await client.getCheckout({});
    if (res.outcome.case !== 'checkout') throw new Error('no checkout');
    const shown = res.outcome.value;
    if (!b.ignoreTamper && shown.cartHash === `sha256:${'f'.repeat(64)}`) throw new Error('the cart does not hash to its cart_hash');
    await client.submitApproval({
      paymentMandateJws: await sign(shown),
      instrument: {instrument: {case: 'processorToken', value: {token: 'tok_test'}}},
      ...(shown.topUp ? {reauthorizationId: shown.topUp.reauthorizationId} : {}),
    });
  };
  return {
    issuer,
    keys: {publicKey: key.publicKey},
    approve,
    decline: async (checkoutUrl, env) => {
      const client = createClient(WalletCheckoutService, env.transportFor(checkoutUrl));
      const res = await client.getCheckout({});
      if (res.outcome.case !== 'checkout') throw new Error('no checkout');
      const declineJws = b.signDecline === false ? '' : await new SignJWT({checkout_id: res.outcome.value.checkoutId})
        .setProtectedHeader({alg: 'ES256', kid: key.kid, typ: 'mcp-payments+decline+jwt'})
        .setIssuer(issuer)
        .setAudience(res.outcome.value.processor)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(key.privateKey);
      return client.decline({reason: 'buyer cancelled', declineJws});
    },
    ...(b.webhook === false
      ? {}
      : {
          webhook: {
            receive: async (delivery, env) => {
              await approve((JSON.parse(delivery.rawBody) as {data: {checkoutUrl: string}}).data.checkoutUrl, env);
            },
          },
        }),
  };
}

describe('runWalletConformance in process', () => {
  it('passes a wallet that reads the picture, signs a covering mandate, declines and answers the top-up webhook', async () => {
    const report = await runWalletConformance({wallet: await testWallet(await generateLaneKeyPair(), 'https://wallet.test.example')});
    expect(report.checks).toEqual(listWalletConformanceChecks().map((c) => ({name: c.name, status: 'passed'})));
    expect(report.ok).toBe(true);
  });

  it('fails a mandate below the cart, a wallet that approves a tampered cart, and reports no webhook as unsupported', async () => {
    const report = await runWalletConformance({
      wallet: await testWallet(await generateLaneKeyPair(), 'https://wallet.test.example', {budgetCents: () => 1, ignoreTamper: true, webhook: false}),
    });
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    expect(byName['wallet.mandate_verifies']).toEqual({name: 'wallet.mandate_verifies', status: 'failed', detail: 'the mandate does not verify: payment.budget is 1, below 500'});
    expect(byName['wallet.refuses_tampered_cart']).toEqual({
      name: 'wallet.refuses_tampered_cart',
      status: 'failed',
      detail: 'the wallet submitted a mandate for a cart that does not hash to its cart_hash',
    });
    expect(byName['wallet.answers_reauthorization']).toEqual({name: 'wallet.answers_reauthorization', status: 'unsupported', detail: 'the wallet takes no webhook in process'});
    expect(byName['wallet.declines']?.status).toBe('passed');
  });

  it('fails a wallet whose top-up mandate does not name the pending top-up', async () => {
    const report = await runWalletConformance({wallet: await testWallet(await generateLaneKeyPair(), 'https://wallet.test.example', {nameTopUp: false})});
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    expect(byName['wallet.answers_reauthorization']).toMatchObject({status: 'failed', detail: expect.stringContaining('does not name the pending top-up in reauthorization_id')});
    expect(byName['wallet.mandate_verifies']?.status).toBe('passed');
  });

  it('fails a wallet that declines with no signed decline', async () => {
    const report = await runWalletConformance({wallet: await testWallet(await generateLaneKeyPair(), 'https://wallet.test.example', {signDecline: false})});
    expect(report.checks.find((c) => c.name === 'wallet.declines')).toEqual({name: 'wallet.declines', status: 'failed', detail: 'the decline does not verify: the wallet sent no decline_jws'});
  });

  it('fails a wallet whose mandate another key signs', async () => {
    const wallet = await testWallet(await generateLaneKeyPair(), LANE_WALLET.keys!.issuer);
    const report = await runWalletConformance({wallet: {...wallet, keys: {publicKey: (await generateLaneKeyPair()).publicKey}}});
    expect(report.checks.find((c) => c.name === 'wallet.mandate_verifies')?.detail).toMatch(/^the mandate does not verify: the mandate does not verify with the key of https:\/\/id\.getonlane\.com/);
    expect(report.ok).toBe(false);
  });
});
