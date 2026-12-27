import {readFileSync} from 'node:fs';
import {RefusalCode} from '@getonlane/mcp-payments-proto';
import {describe, expect, it} from 'vitest';
import {createClient} from '@connectrpc/connect';
import {createConnectTransport} from '@connectrpc/connect-web';
import {BillingService, CheckoutService, DisputeService} from '@getonlane/mcp-payments-proto/processor/v1';
import {CheckoutService as WalletCheckoutService, CheckoutStatus} from '@getonlane/mcp-payments-proto/wallet/v1';
import {SignJWT} from 'jose';
import {computeCartHash} from '../../../packages/mcp-payments/src/mandates/cart-mandate.js';
import {price} from '../../../packages/mcp-payments/src/index.js';
import {defineProvider} from '../../../packages/mcp-payments/src/providers.js';
import {generateLaneKeyPair} from '../../../packages/mcp-payments/src/signing.js';
import {runConformance} from '@getonlane/mcp-payments/providers/conformance';
import {channelFor, processorClients} from '../../../packages/mcp-payments/src/transport/connect.js';
import {createSinglePortServer} from './single-port.js';
import {REVERSE_PROXY_ROUTES, createSplitServiceRouters} from './split-processes.js';

const CLIENT_ID = 'mcpc_dev_processor';
const CLIENT_SECRET = 'mcps_test_dev_processor';
const AUTH = {type: 'basic', username: CLIENT_ID, password: CLIENT_SECRET} as const;
const RESOURCE = new URL('https://merchant.template.example/mcp');
const EXPECTED_PASSED = [
  'unauthenticated',
  'rpcs.processor.CheckoutService',
  'rpcs.processor.BillingService',
  'rpcs.processor.DisputeService',
  'processor.session_round_trip',
  'processor.cart_immutability',
];

describe('multi-service-processor example', () => {
  it('passes conformance when the processor services and the wallet service share a single port', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'tpl-single-m'}),
      generateLaneKeyPair({kid: 'tpl-single-w'}),
    ]);
    const single = await createSinglePortServer({
      auth: AUTH,
      baseUrl: 'http://127.0.0.1:3009',
      merchantPublicKey: merchantKey.publicKey as CryptoKey,
      walletPublicKey: walletKey.publicKey as CryptoKey,
    });
    const report = await runConformance(defineProvider(single.providerJson), {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      resource: RESOURCE,
      signingKeys: merchantKey,
      walletKey,
      fetchImpl: single.fetch,
    });
    expect(report.filter((c) => c.status === 'failed')).toEqual([]);
    expect(report.filter((c) => c.status === 'passed').map((c) => c.name)).toEqual(EXPECTED_PASSED);
  });

  it('passes conformance, isolates the settlement (:3009) and wallet (:3011) boundaries, and approves through the wallet at the checkout_url', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'tpl-split-m'}),
      generateLaneKeyPair({kid: 'tpl-split-w'}),
    ]);
    const split = await createSplitServiceRouters({
      auth: AUTH,
      baseUrl: 'http://127.0.0.1:8080',
      merchantPublicKey: merchantKey.publicKey as CryptoKey,
      walletPublicKey: walletKey.publicKey as CryptoKey,
    });
    const splitProvider = defineProvider(split.providerJson);
    const report = await runConformance(splitProvider, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      resource: RESOURCE,
      signingKeys: merchantKey,
      walletKey,
      fetchImpl: split.fetch,
    });
    expect(report.filter((c) => c.status === 'failed')).toEqual([]);
    expect(report.filter((c) => c.status === 'passed').map((c) => c.name)).toEqual(EXPECTED_PASSED);

    expect(split.routedCalls.some((c) => c.target === 'settlement' && c.pathname.startsWith(`/${CheckoutService.typeName}/`))).toBe(true);
    expect(split.routedCalls.some((c) => c.target === 'settlement' && c.pathname.startsWith(`/${BillingService.typeName}/`))).toBe(true);
    expect(split.routedCalls.some((c) => c.target === 'settlement' && c.pathname.startsWith(`/${DisputeService.typeName}/`))).toBe(true);
    const sessionRequest = new Request(`http://127.0.0.1:3009/${CheckoutService.typeName}/GetSession`, {method: 'POST', body: '{}'});
    expect((await split.wallet(sessionRequest.clone())).status).toBe(404);

    const rpc = processorClients(
      channelFor(splitProvider, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: split.fetch}),
    );
    const now = Math.floor(Date.now() / 1000);
    const checkoutId = 'chk_tpl_split_1';
    const toolCall = {tool_name: 'buy_report', args_hash: '0'.repeat(64)};
    const lineItems = [{id: 'report', version: 1, title: 'Report', quantity: 1, price: price.fixed(900)}];
    const acceptedProcessors = [splitProvider.keys!.issuer];
    const acceptedWallets = ['https://wallet.template.example'];
    const cartHash = await computeCartHash({resource: RESOURCE.href, checkoutId, sessionOwner: 'buyer_1', toolCall, lineItems, maximumTotalCents: 900, expectedTotalCents: 900, acceptedProcessors, acceptedWallets});
    const cartJws = await new SignJWT({
      iss: RESOURCE.href, sub: 'buyer_1', jti: 'cm_tpl', iat: now, exp: now + 900, checkout_id: checkoutId, cart_hash: cartHash, currency: 'USD',
      tool_call: toolCall, accepted_processors: acceptedProcessors, accepted_wallets: acceptedWallets, maximum_total_cents: 900, expected_total_cents: 900, line_items: lineItems,
    })
      .setProtectedHeader({alg: merchantKey.alg!, typ: 'ap2+cart+jwt', kid: merchantKey.kid})
      .sign(merchantKey.privateKey);
    const created = await rpc.processorCheckout.createCheckout({checkoutId, cartMandateJws: cartJws});
    if (created.outcome.case !== 'session') throw new Error('expected session');
    expect(created.outcome.value.checkoutUrl).toBe(split.checkoutUrlOf(checkoutId));
    const wallet = createClient(WalletCheckoutService, createConnectTransport({baseUrl: created.outcome.value.checkoutUrl!, fetch: split.fetch}));
    expect((await wallet.getCheckout({})).outcome).toMatchObject({case: 'checkout', value: {status: CheckoutStatus.AWAITING_APPROVAL, cartHash, acceptedWallets}});
    const pm = (iss: string, jti: string) =>
      new SignJWT({
        vct: 'mandate.payment.open.1', iss, sub: 'buyer_1', aud: splitProvider.keys!.issuer, jti, iat: now, exp: now + 900, checkout_id: checkoutId,
        constraints: {'payment.budget': {max: 900, currency: 'USD'}, 'payment.reference': {conditional_transaction_id: cartHash}},
      })
        .setProtectedHeader({alg: walletKey.alg!, typ: 'ap2+payment-mandate+jwt', kid: walletKey.kid})
        .sign(walletKey.privateKey);
    const instrument = {instrument: {case: 'processorToken' as const, value: {token: 'tok_tpl'}}};
    expect((await wallet.submitApproval({paymentMandateJws: await pm('https://wallet.other.example', 'pm_other'), instrument})).outcome).toMatchObject({case: 'refusal', value: {code: RefusalCode.WALLET_NOT_ACCEPTED}});
    expect((await wallet.submitApproval({paymentMandateJws: await pm(acceptedWallets[0]!, 'pm_tpl'), instrument})).outcome.case).toBe('approved');
    expect(split.routedCalls.some((c) => c.target === 'wallet' && c.pathname.startsWith('/checkouts/'))).toBe(true);
    const session = await rpc.processorCheckout.getCheckout({checkoutId});
    expect(session.outcome).toMatchObject({case: 'read', value: {session: {paymentMandateJws: expect.any(String)}}});
  });

  it('ships Caddyfile and nginx.conf rules matching every split service prefix and port', () => {
    const caddyfile = readFileSync(new URL('../Caddyfile', import.meta.url), 'utf8');
    const nginxConf = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8');
    for (const rule of REVERSE_PROXY_ROUTES) {
      expect(caddyfile).toContain(`handle ${rule.prefix}*`);
      expect(caddyfile).toContain(`reverse_proxy 127.0.0.1:${rule.port}`);
      expect(nginxConf).toContain(`location ^~ ${rule.prefix}`);
      expect(nginxConf).toContain(`proxy_pass http://127.0.0.1:${rule.port};`);
    }
  });
});
