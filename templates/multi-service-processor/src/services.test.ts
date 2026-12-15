import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {
  BuyerVaultService,
  ProcessorBillingService,
  ProcessorDisputeService,
  ProcessorSessionService,
  WalletService,
} from '@getonlane/mcp-payments-proto';
import {defineProvider, generateLaneKeyPair} from '../../../packages/mcp-payments/src/index.js';
import {runConformance, runServiceConformance} from '@getonlane/mcp-payments/conformance';
import {channelFor, processorClients} from '../../../packages/mcp-payments/src/transport/connect.js';
import {createSinglePortServer} from './single-port.js';
import {REVERSE_PROXY_ROUTES, createSplitServiceRouters} from './split-processes.js';

const CLIENT_ID = 'mcpc_dev_processor';
const CLIENT_SECRET = 'mcps_test_dev_processor';
const AUTH = {type: 'basic', username: CLIENT_ID, password: CLIENT_SECRET} as const;
const RESOURCE = new URL('https://merchant.template.example/mcp');
const EXPECTED_PASSED = [
  'rpcs.ProcessorSessionService',
  'rpcs.ProcessorBillingService',
  'rpcs.BuyerVaultService',
  'rpcs.ProcessorDisputeService',
  'rpcs.WalletService',
  'unauthenticated',
  'processor.session_round_trip',
  'processor.cart_immutability',
  'processor.wallet_approval_and_charge',
  'processor.subscription_lifecycle',
  'processor.budget_only_and_reauthorization',
  'buyer_vault.round_trip',
  'processor_dispute.validation',
  'wallet.decline_and_tamper',
];

describe('multi-service-processor template', () => {
  it('passes conformance when all 5 services multiplex onto a single Connect router and port', async () => {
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

  it('passes conformance and isolates service boundaries when split across settlement (:3009), vault (:3010), and wallet (:3011)', async () => {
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

    expect(split.routedCalls.some((c) => c.target === 'settlement' && c.pathname.startsWith(`/${ProcessorSessionService.typeName}/`))).toBe(true);
    expect(split.routedCalls.some((c) => c.target === 'settlement' && c.pathname.startsWith(`/${ProcessorBillingService.typeName}/`))).toBe(true);
    expect(split.routedCalls.some((c) => c.target === 'settlement' && c.pathname.startsWith(`/${ProcessorDisputeService.typeName}/`))).toBe(true);
    expect(split.routedCalls.some((c) => c.target === 'vault' && c.pathname.startsWith(`/${BuyerVaultService.typeName}/`))).toBe(true);
    expect(split.routedCalls.some((c) => c.target === 'wallet' && c.pathname.startsWith(`/${WalletService.typeName}/`))).toBe(true);

    const vaultRequest = new Request(`http://127.0.0.1:3010/${BuyerVaultService.typeName}/ListBuyerPaymentMethods`, {method: 'POST', body: '{}'});
    expect((await split.settlement(vaultRequest.clone())).status).toBe(404);
    expect((await split.wallet(vaultRequest.clone())).status).toBe(404);

    const sessionRequest = new Request(`http://127.0.0.1:3009/${ProcessorSessionService.typeName}/GetSession`, {method: 'POST', body: '{}'});
    expect((await split.vault(sessionRequest.clone())).status).toBe(404);
    expect((await split.wallet(sessionRequest.clone())).status).toBe(404);

    const rpc = processorClients(
      channelFor(splitProvider, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: split.fetch}),
    );
    const buyerId = `sha256:${'9'.repeat(64)}`;
    const vaulted = await rpc.buyerVault.vaultBuyerPaymentMethod({
      buyerId,
      source: {case: 'fromToken', value: {paymentMethodToken: 'tok_split', cardFingerprint: 'fp_split', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030}},
    });
    expect(vaulted.outcome.case).toBe('vaulted');
    const listed = await rpc.buyerVault.listBuyerPaymentMethods({buyerId});
    expect(listed.outcome).toMatchObject({case: 'list', value: {paymentMethods: [{last4: '4242'}]}});

    const isolatedVault = await runServiceConformance({
      baseUrl: 'http://127.0.0.1:3010',
      services: ['BuyerVaultService'],
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) => split.vault(new Request(input, init))) as typeof fetch,
    });
    expect(isolatedVault.ok).toBe(true);
    expect(isolatedVault.passed).toBe(3);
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
