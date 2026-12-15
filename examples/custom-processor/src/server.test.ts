import {AttributionStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {VariablePrice, computeProofHash, defineProvider, generateLaneKeyPair} from '../../../packages/mcp-payments/src/index.js';
import {runConformance, runServiceConformance} from '@getonlane/mcp-payments/conformance';
import {computeCartHash} from '../../../packages/mcp-payments/src/mandates/cart-mandate.js';
import {channelFor, processorClients} from '../../../packages/mcp-payments/src/transport/connect.js';
import {createCustomProcessor} from './server.js';

const CLIENT_ID = 'mcpc_custom_processor';
const CLIENT_SECRET = 'mcps_test_custom_processor';
const AUTH = {type: 'basic', username: CLIENT_ID, password: CLIENT_SECRET} as const;
const RESOURCE = new URL('https://merchant.custom.example/mcp');

describe('standalone reference custom processor (4 processor services + WalletService)', () => {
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
    ]);

    const vaultReport = await runServiceConformance({
      provider,
      services: ['BuyerVaultService'],
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetchImpl: server.fetch,
    });
    expect(vaultReport.ok).toBe(true);
    expect(vaultReport.passed).toBe(3);
  });

  it('enforces budget limits (reauthorizationRequired), buyer card vaulting, and dispute proof_hash attribution', async () => {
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
    const lineItems = [{id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'per call', quote_cents: 500})}];
    const toolCall = {tool_name: 'run_usage', args_hash: '0'.repeat(64)};
    const acceptedProcessors = [provider.keys!.issuer];
    const cartHash = computeCartHash({
      resource: RESOURCE.href,
      checkoutId,
      sessionOwner: 'buyer_1',
      toolCall,
      lineItems,
      maximumTotalCents: 500,
      predictedBudgetCents: 500,
      acceptedProcessors,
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
      maximum_total_cents: 500,
      predicted_budget_cents: 500,
      line_items: lineItems,
    })
      .setProtectedHeader({alg: merchantKey.alg, typ: 'ap2+cart+jwt', kid: merchantKey.kid})
      .sign(merchantKey.privateKey);
    expect((await rpc.processorSession.createSession({checkoutId, cartMandateJws: cartJws})).outcome.case).toBe('session');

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
    expect((await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws: pmJws, idempotencyKey: 'acc-1'})).outcome.case).toBe('accepted');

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
    expect(over.outcome.case).toBe('reauthorizationRequired');

    const deliverable = 'Delivered analysis PDF';
    const proofHash = computeProofHash(deliverable);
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
    expect((await rpc.processorSession.closeSession({checkoutId, orderId: 'ord_custom_1', orderConfirmationJws: orderJws})).outcome.case).toBe('closed');

    const disputeId = server.openDispute(checkoutId);
    const verified = await rpc.processorDispute.contestDispute({
      disputeId,
      idempotencyKey: 'dsp_v1',
      summary: 'Delivered analysis PDF.',
      evidence: {content: {case: 'text', value: deliverable}},
    });
    expect(verified.outcome).toMatchObject({case: 'receipt', value: {attributionStatus: AttributionStatus.VERIFIED, submittedProofHash: proofHash, committedProofHash: proofHash}});

    const mismatch = await rpc.processorDispute.contestDispute({
      disputeId,
      idempotencyKey: 'dsp_v2',
      summary: 'Wrong payload.',
      evidence: {content: {case: 'text', value: 'tampered payload'}},
    });
    expect(mismatch.outcome).toMatchObject({case: 'receipt', value: {attributionStatus: AttributionStatus.MISMATCH}});

    const buyerId = `sha256:${'b'.repeat(64)}`;
    const vaulted = await rpc.buyerVault.vaultBuyerPaymentMethod({
      buyerId,
      source: {case: 'fromToken', value: {paymentMethodToken: 'tok_1', cardFingerprint: 'fp_1', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030}},
    });
    if (vaulted.outcome.case !== 'vaulted' || !vaulted.outcome.value.paymentMethod) throw new Error('expected vaulted');
    const cardId = vaulted.outcome.value.paymentMethod.cardId;
    const listed = await rpc.buyerVault.listBuyerPaymentMethods({buyerId});
    expect(listed.outcome).toMatchObject({case: 'list', value: {paymentMethods: [{cardId, last4: '4242'}]}});
    expect((await rpc.buyerVault.detachBuyerPaymentMethod({cardId})).outcome.case).toBe('detached');
  });
});
