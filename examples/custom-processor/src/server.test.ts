import {createClient} from '@connectrpc/connect';
import {createConnectTransport} from '@connectrpc/connect-web';
import {RefusalCode} from '@getonlane/mcp-payments-proto';
import {AttributionStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {CheckoutService as WalletCheckoutService, CheckoutStatus} from '@getonlane/mcp-payments-proto/wallet/v1';
import {SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {computeProofHash, price} from '../../../packages/mcp-payments/src/index.js';
import {defineProvider} from '../../../packages/mcp-payments/src/providers.js';
import {generateLaneKeyPair} from '../../../packages/mcp-payments/src/signing.js';
import {runConformance, runServiceConformance} from '@getonlane/mcp-payments/providers/conformance';
import {computeCartHash} from '../../../packages/mcp-payments/src/mandates/cart-mandate.js';
import {channelFor, processorClients} from '../../../packages/mcp-payments/src/transport/connect.js';
import {createCustomProcessor} from './server.js';

const CLIENT_ID = 'mcpc_custom_processor';
const CLIENT_SECRET = 'mcps_test_custom_processor';
const AUTH = {type: 'basic', username: CLIENT_ID, password: CLIENT_SECRET} as const;
const RESOURCE = new URL('https://merchant.custom.example/mcp');

describe('standalone reference custom processor (3 processor services + the wallet CheckoutService at each checkout_url)', () => {
  it('passes every applicable check of runConformance using only @getonlane/mcp-payments-proto', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'cust-m-1'}),
      generateLaneKeyPair({kid: 'cust-w-1'}),
    ]);
    const server = await createCustomProcessor({
      auth: AUTH,
      merchantPublicKey: merchantKey.publicKey as CryptoKey,
      walletPublicKey: walletKey.publicKey as CryptoKey,
    });
    const provider = defineProvider(server.providerJson);
    const report = await runConformance(provider, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      resource: RESOURCE,
      signingKeys: merchantKey,
      walletKey,
      openDispute: server.openDispute,
      fetchImpl: server.fetch,
    });
    expect(report.filter((c) => c.status === 'failed')).toEqual([]);
    expect(report.filter((c) => c.status === 'passed').map((c) => c.name)).toEqual([
      'unauthenticated',
      'rpcs.processor.CheckoutService',
      'rpcs.processor.BillingService',
      'rpcs.processor.DisputeService',
      'processor.session_round_trip',
      'processor.cart_immutability',
    ]);

    const disputeReport = await runServiceConformance({
      provider,
      services: ['mcp_payments.processor.v1.DisputeService'],
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetchImpl: server.fetch,
    });
    expect(disputeReport.ok).toBe(true);
  });

  it('approves at the checkout_url, enforces budget limits with a top-up, declines a top-up with a rejection receipt, and attributes a dispute proof_hash', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'cust-m-2'}),
      generateLaneKeyPair({kid: 'cust-w-2'}),
    ]);
    const server = await createCustomProcessor({
      auth: AUTH,
      merchantPublicKey: merchantKey.publicKey as CryptoKey,
      walletPublicKey: walletKey.publicKey as CryptoKey,
    });
    const provider = defineProvider(server.providerJson);
    const rpc = processorClients(channelFor(provider, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: server.fetch}));
    const now = Math.floor(Date.now() / 1000);
    const checkoutId = 'chk_custom_budget_1';
    const lineItems = [{id: 'usage', version: 1, title: 'Usage', quantity: 1, price: price.variable('per call', {maxCentsPerCharge: 1_000_000, expectedCents: 500})}];
    const toolCall = {tool_name: 'run_usage', args_hash: '0'.repeat(64)};
    const acceptedProcessors = [provider.keys!.issuer];
    const acceptedWallets = ['https://wallet.custom.example'];
    const cartHash = await computeCartHash({
      resource: RESOURCE.href,
      checkoutId,
      sessionOwner: 'buyer_1',
      toolCall,
      lineItems,
      maximumTotalCents: 500,
      expectedTotalCents: 500,
      acceptedProcessors,
      acceptedWallets,
    });

    const cartJws = await new SignJWT({
      iss: RESOURCE.href,
      sub: 'buyer_1',
      jti: 'cm_1',
      iat: now,
      exp: now + 900,
      checkout_id: checkoutId,
      cart_hash: cartHash,
      currency: 'USD',
      tool_call: toolCall,
      accepted_processors: acceptedProcessors,
      accepted_wallets: acceptedWallets,
      maximum_total_cents: 500,
      expected_total_cents: 500,
      line_items: lineItems,
    })
      .setProtectedHeader({alg: merchantKey.alg, typ: 'ap2+cart+jwt', kid: merchantKey.kid})
      .sign(merchantKey.privateKey);
    const created = await rpc.processorCheckout.createCheckout({checkoutId, cartMandateJws: cartJws});
    if (created.outcome.case !== 'session') throw new Error('expected session');
    const checkoutUrl = created.outcome.value.checkoutUrl;
    expect(checkoutUrl).toBe(server.checkoutUrlOf(checkoutId));
    const wallet = createClient(WalletCheckoutService, createConnectTransport({baseUrl: checkoutUrl, fetch: server.fetch}));
    const forged = createClient(WalletCheckoutService, createConnectTransport({baseUrl: `${checkoutUrl.slice(0, -4)}AAAA`, fetch: server.fetch}));
    await expect(forged.getCheckout({})).rejects.toMatchObject({code: 5});
    const picture = await wallet.getCheckout({});
    expect(picture.outcome).toMatchObject({case: 'checkout', value: {checkoutId, status: CheckoutStatus.AWAITING_APPROVAL, cartHash, acceptedWallets, processor: provider.keys!.issuer}});

    const pmJws = await new SignJWT({
      vct: 'mandate.payment.open.1',
      iss: 'https://wallet.custom.example',
      sub: 'buyer_1',
      aud: provider.keys!.issuer,
      jti: 'pm_budget_1',
      iat: now,
      exp: now + 900,
      checkout_id: checkoutId,
      constraints: {
        'payment.budget': {max: 500, currency: 'USD'},
        'payment.allowed_payees': {allowed: [RESOURCE.href]},
        'payment.reference': {conditional_transaction_id: cartHash},
      },
    })
      .setProtectedHeader({alg: walletKey.alg, typ: 'ap2+payment-mandate+jwt', kid: walletKey.kid})
      .sign(walletKey.privateKey);
    const instrument = {instrument: {case: 'processorToken' as const, value: {token: 'tok_hosted_fields_1'}}};
    expect((await wallet.submitApproval({paymentMandateJws: pmJws, instrument, idempotencyKey: 'acc-1'})).outcome.case).toBe('approved');

    const overBudgetJws = await new SignJWT({
      iss: RESOURCE.href,
      jti: 'rcp_over',
      iat: now,
      checkout_id: checkoutId,
      payment_mandate_id: 'pm_budget_1',
      idempotency_key: 'chg_over',
      line_item_id: 'usage',
      amount_cents: 700,
    })
      .setProtectedHeader({alg: merchantKey.alg, typ: 'lane+charge-receipt+jwt', kid: merchantKey.kid})
      .sign(merchantKey.privateKey);
    const over = await rpc.processorBilling.recordCharge({checkoutId, idempotencyKey: 'chg_over', chargeReceiptJws: overBudgetJws});
    if (over.outcome.case !== 'reauthorizationRequired') throw new Error('expected reauthorizationRequired');
    expect(over.outcome.value.checkoutUrl).toBe(checkoutUrl);
    const topUp = await wallet.getCheckout({});
    expect(topUp.outcome).toMatchObject({case: 'checkout', value: {status: CheckoutStatus.TOP_UP_REQUESTED, topUp: {reauthorizationId: over.outcome.value.reauthorizationId, recordedCents: 0n}}});
    expect((await wallet.decline({reauthorizationId: 'reauth_other'})).outcome).toMatchObject({case: 'refusal', value: {code: RefusalCode.CHECKOUT_NOT_APPROVED}});
    const declined = await wallet.decline({reauthorizationId: over.outcome.value.reauthorizationId, reason: 'over budget'});
    if (declined.outcome.case !== 'declined') throw new Error('expected declined');
    expect(declined.outcome.value.rejectionReceiptJws.split('.')).toHaveLength(3);
    expect((await wallet.getCheckout({})).outcome).toMatchObject({case: 'checkout', value: {status: CheckoutStatus.AUTHORIZED}});

    const deliverable = 'Delivered analysis PDF';
    const proofHash = await computeProofHash(deliverable);
    const orderJws = await new SignJWT({
      iss: RESOURCE.href,
      iat: now,
      jti: 'ord_1',
      order_id: 'ord_custom_1',
      checkout_id: checkoutId,
      cart_hash: cartHash,
      payment_mandate_id: 'pm_budget_1',
      proof_hash: proofHash,
    })
      .setProtectedHeader({alg: merchantKey.alg, typ: 'ap2+order-confirmation+jwt', kid: merchantKey.kid})
      .sign(merchantKey.privateKey);
    expect((await rpc.processorCheckout.closeCheckout({checkoutId, orderId: 'ord_custom_1', orderConfirmationJws: orderJws})).outcome.case).toBe('closed');

    const disputeId = server.openDispute(checkoutId);
    const verified = await rpc.processorDispute.submitDisputeEvidence({
      disputeId,
      idempotencyKey: 'dsp_v1',
      summary: 'Delivered analysis PDF.',
      evidence: {content: {case: 'text', value: deliverable}},
    });
    expect(verified.outcome).toMatchObject({case: 'receipt', value: {attributionStatus: AttributionStatus.VERIFIED, submittedProofHash: proofHash, committedProofHash: proofHash}});

    const mismatch = await rpc.processorDispute.submitDisputeEvidence({
      disputeId,
      idempotencyKey: 'dsp_v2',
      summary: 'Wrong payload.',
      evidence: {content: {case: 'text', value: 'tampered payload'}},
    });
    expect(mismatch.outcome).toMatchObject({case: 'receipt', value: {attributionStatus: AttributionStatus.MISMATCH}});

    await expect(wallet.getCheckout({})).rejects.toMatchObject({code: 5});
  });
});
