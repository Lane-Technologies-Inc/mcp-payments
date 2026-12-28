import {CheckoutService, CheckoutState, CloseStatus} from '@getonlane/mcp-payments-proto/merchant/v1';
import {CheckoutSessionStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import type {OpenPaymentMandate} from '../ap2.js';
import type {CallerIdentity} from '../checkout/identities.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import type {LaneIssuerKeySource} from '../lib/crypto.js';
import {exportPublicJwks, generateLaneKeyPair} from '../lib/crypto.js';
import {instantToProto} from '../lib/proto.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {PaymentReceiptMandate} from '../mandates/receipts.js';
import {keySigner} from '../signer/signers.js';
import {LanePaymentsError, channelFor, processorClients} from '../transport/connect.js';
import {HOSTED_CARD_CHECKOUT, LANE_PROCESSOR, LANE_WALLET} from '../transport/providers.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';
import type {Acting, ActingCaller, LaneClient} from './base.js';
import {openCheckout} from './freeze-checkout.js';
import {MerchantConfig} from './merchant.js';
import {closeCheckout} from './settlement.js';

const RESOURCE = new URL('https://shop.verify.example/mcp');
const PROCESSOR = LANE_PROCESSOR.keys!.issuer;
const CALLER: CallerIdentity = {sub: 'buyer_verify_1', clientResource: 'https://agent.example/client'};
const NOW = Math.floor(Date.now() / 1000);

async function buildArtifacts(overrides: {
  checkoutId?: string;
  sessionCheckoutId?: string;
  cartCheckoutId?: string;
  mandateCheckoutId?: string;
  mandateCartHash?: string;
  receiptCheckoutId?: string;
  receiptCartHash?: string;
  receiptMandateId?: string;
  receiptIssuer?: string;
  receiptAudience?: string;
  receiptExp?: number | null;
  receiptOrderId?: string;
  tamperReceipt?: boolean;
  wrongProcessorKey?: boolean;
  closeCheckoutId?: string;
  closeOrderId?: string;
  closeCartHash?: string;
} = {}) {
  const checkoutId = overrides.checkoutId ?? 'chk_verify_1';
  const [merchantKey, walletKey, procKey, attackerKey] = await Promise.all([
    generateLaneKeyPair({kid: 'm_verify'}),
    generateLaneKeyPair({kid: 'w_verify'}),
    generateLaneKeyPair({kid: 'p_verify'}),
    generateLaneKeyPair({kid: 'p_attacker'}),
  ]);
  const toolCall = {tool_name: 'run_task', args_hash: '0'.repeat(64)};
  const cartHash = await computeCartHash({
    resource: RESOURCE.href,
    checkoutId: overrides.cartCheckoutId ?? checkoutId,
    sessionOwner: CALLER.sub,
    environment: 'sandbox',
    lineItems: [],
    maximumTotalCents: 1000,
    toolCall,
    acceptedProcessors: [PROCESSOR],
  });
  const cart = new CartMandate({
    iss: RESOURCE.href,
    sub: CALLER.sub,
    aud: PROCESSOR,
    jti: 'cm_verify_1',
    iat: NOW,
    exp: NOW + 900,
    checkout_id: overrides.cartCheckoutId ?? checkoutId,
    cart_hash: cartHash,
    environment: 'sandbox',
    currency: 'USD',
    maximum_total_cents: 1000,
    line_items: [],
    tool_call: toolCall,
    accepted_processors: [PROCESSOR],
  });
  const cartMandateJws = await signJws(merchantKey, cart);
  const paymentMandate: OpenPaymentMandate = {
    vct: 'mandate.payment.open.1',
    iss: LANE_WALLET.keys!.issuer,
    sub: CALLER.sub,
    aud: PROCESSOR,
    jti: 'pm_verify_1',
    iat: NOW,
    exp: NOW + 3600,
    checkout_id: overrides.mandateCheckoutId ?? checkoutId,
    environment: 'sandbox',
    constraints: {
      'payment.budget': {currency: 'USD', max: 1000},
      'payment.allowed_payees': {allowed: [RESOURCE.href]},
      'payment.reference': {conditional_transaction_id: overrides.mandateCartHash ?? cartHash},
    },
  };
  const paymentMandateJws = await signJws(walletKey, {jwtType: 'mandate+sd-jwt', toJwtClaims: () => paymentMandate});

  const signReceipt = async (status: 'funds_held' | 'funds_settled') => {
    const signingKey = overrides.wrongProcessorKey ? attackerKey : procKey;
    const expField = overrides.receiptExp === null ? {} : {exp: overrides.receiptExp ?? NOW + 3600};
    const rawClaims: Record<string, unknown> = {
      vct: 'ap2.payment_receipt.1',
      iss: overrides.receiptIssuer ?? PROCESSOR,
      aud: overrides.receiptAudience ?? RESOURCE.href,
      jti: status === 'funds_settled' ? 'prs_verify_1' : 'pr_verify_1',
      iat: NOW,
      ...expField,
      payment_mandate_id: overrides.receiptMandateId ?? 'pm_verify_1',
      payment_id: 'pay_verify_1',
      payment_status: {status},
      payment_method_details: {
        environment: 'sandbox',
        cart_hash: overrides.receiptCartHash ?? cartHash,
        checkout_id: overrides.receiptCheckoutId ?? checkoutId,
        ...(status === 'funds_settled' ? {order_id: overrides.receiptOrderId ?? 'ord_verify_1'} : {}),
      },
    };
    let jws =
      overrides.receiptExp === null
        ? await signJws(signingKey, {jwtType: 'ap2+payment-receipt+jwt', toJwtClaims: () => rawClaims})
        : await signJws(
            signingKey,
            new PaymentReceiptMandate({
              iss: overrides.receiptIssuer ?? PROCESSOR,
              aud: overrides.receiptAudience ?? RESOURCE.href,
              jti: status === 'funds_settled' ? 'prs_verify_1' : 'pr_verify_1',
              iat: NOW,
              exp: overrides.receiptExp ?? NOW + 3600,
              payment_mandate_id: overrides.receiptMandateId ?? 'pm_verify_1',
              payment_id: 'pay_verify_1',
              payment_status: {status},
              payment_method_details: {
                environment: 'sandbox',
                cart_hash: overrides.receiptCartHash ?? cartHash,
                checkout_id: overrides.receiptCheckoutId ?? checkoutId,
                ...(status === 'funds_settled' ? {order_id: overrides.receiptOrderId ?? 'ord_verify_1'} : {}),
              },
            }),
          );
    if (overrides.tamperReceipt) {
      const parts = jws.split('.');
      const sig = parts[2]!;
      const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
      jws = `${parts[0]}.${parts[1]}.${flipped}`;
    }
    return jws;
  };

  const paymentReceiptJws = await signReceipt('funds_held');
  const settlementReceiptJws = await signReceipt('funds_settled');

  const checkout = {
    checkoutId: overrides.closeCheckoutId ?? checkoutId,
    version: 2,
    state: CheckoutState.AUTHORIZED,
    updatedAt: instantToProto(instantFromUnixSeconds(NOW), 'updated_at'),
    cartMandateJws,
    quoteId: 'q_verify_1',
  };
  const session = {
    checkoutId: overrides.sessionCheckoutId ?? checkoutId,
    status: CheckoutSessionStatus.AUTHORIZED,
    amountCents: 1000n,
    currency: 'USD',
    chargeCount: 0,
    paymentMandateJws,
    paymentReceiptJws,
    subscriptions: [],
  };

  return {
    checkoutId,
    merchantKey,
    procKey,
    cartHash,
    checkout,
    session,
    settlementReceiptJws,
    closeResponse: {
      status: CloseStatus.CLOSED,
      orderId: overrides.closeOrderId ?? 'ord_verify_1',
      checkoutId: overrides.closeCheckoutId ?? checkoutId,
      cartHash: overrides.closeCartHash ?? cartHash,
      paymentMandateId: 'pm_verify_1',
      confirmedAt: instantToProto(instantFromUnixSeconds(NOW), 'confirmed_at'),
      checkout: {...checkout, state: CheckoutState.CLOSED},
      paymentReceiptJws: settlementReceiptJws,
    },
  };
}

function makeClient(
  artifacts: Awaited<ReturnType<typeof buildArtifacts>>,
  processorKeySource?: LaneIssuerKeySource,
) {
  const mock = laneMock((on) => {
    on.service(CheckoutService, {
      openCheckout: async () => ({
        outcome: {case: 'authorized', value: {checkout: artifacts.checkout, session: artifacts.session}},
      }),
      closeCheckout: async () => ({
        outcome: {case: 'closed', value: artifacts.closeResponse},
      }),
    });
  });
  const channel = channelFor(LANE_PROCESSOR, {
    clientId: 'mcpc_verify',
    clientSecret: 'mcps_test_verify',
    fetchImpl: mock.fetch,
  });
  const client: LaneClient = {
    merchant: new MerchantConfig({resource: RESOURCE}),
    explicitResource: true,
    provider: LANE_PROCESSOR,
    supportedPaymentMethods: [LANE_WALLET, HOSTED_CARD_CHECKOUT],
    rpc: processorClients(channel),
    signer: keySigner(artifacts.merchantKey, new URL('https://shop.verify.example/.well-known/lane-sig-jwks.json')),
    ...(processorKeySource ? {processorKeySource} : {}),
  };
  const asCaller: ActingCaller = {ok: true, client, caller: CALLER};
  const asActing: Acting = {ok: true, client, actor: CALLER};
  return {
    open: (checkoutId: string) =>
      openCheckout(asCaller, checkoutId, undefined, {}, {}, (fields) => ({paid: true as const, ...fields})),
    close: (checkoutId: string, orderId: string) => closeCheckout(asActing, {checkoutId, orderId}),
  };
}

describe('openCheckout and closeCheckout cryptographic receipt verification and claim consistency', () => {
  it('cryptographically verifies processor PaymentReceiptMandate JWS via publicKey and jwksUri on openCheckout and closeCheckout', async () => {
    const artifacts = await buildArtifacts();
    const withPublicKey = makeClient(artifacts, {publicKey: artifacts.procKey.publicKey});
    const opened = await withPublicKey.open(artifacts.checkoutId);
    expect(opened.paid).toBe(true);
    const closed = await withPublicKey.close(artifacts.checkoutId, 'ord_verify_1');
    expect(closed.ok).toBe(true);

    const jwks = await exportPublicJwks(artifacts.procKey);
    let jwksFetches = 0;
    const withJwks = makeClient(artifacts, {
      jwksUri: new URL(LANE_PROCESSOR.keys!.jwksUrl),
      fetchImpl: (async () => {
        jwksFetches += 1;
        return Response.json(jwks);
      }) as typeof fetch,
    });
    expect((await withJwks.open(artifacts.checkoutId)).paid).toBe(true);
    expect((await withJwks.close(artifacts.checkoutId, 'ord_verify_1')).ok).toBe(true);
    expect(jwksFetches).toBe(1);
  });

  it.each([
    ['tampered signature', {tamperReceipt: true}, /failed verification/],
    ['wrong processor key', {wrongProcessorKey: true}, /failed verification/],
    ['wrong issuer', {receiptIssuer: 'https://evil.example/issuer'}, /failed verification/],
    ['wrong audience', {receiptAudience: 'https://other.example/mcp'}, /failed verification/],
    ['expired receipt', {receiptExp: NOW - 120}, /failed verification/],
    ['missing exp', {receiptExp: null}, /failed verification/],
  ] as const)('rejects %s during cryptographic verification on openCheckout and closeCheckout', async (_label, overrides, pattern) => {
    const artifacts = await buildArtifacts(overrides);
    const client = makeClient(artifacts, {publicKey: artifacts.procKey.publicKey});
    await expect(client.open(artifacts.checkoutId)).rejects.toMatchObject({
      name: LanePaymentsError.name,
      status: 502,
      message: expect.stringMatching(pattern),
    });
    await expect(client.close(artifacts.checkoutId, 'ord_verify_1')).rejects.toMatchObject({
      name: LanePaymentsError.name,
      status: 502,
      message: expect.stringMatching(pattern),
    });
  });

  it.each([
    ['session checkout_id mismatch', {sessionCheckoutId: 'chk_other'}, /checkout_id/],
    ['cart checkout_id mismatch', {cartCheckoutId: 'chk_other'}, /checkout_id/],
    ['mandate checkout_id mismatch', {mandateCheckoutId: 'chk_other'}, /checkout_id/],
    ['mandate cart_hash mismatch', {mandateCartHash: `sha256:${'f'.repeat(64)}`}, /cart_hash/],
    ['receipt checkout_id mismatch', {receiptCheckoutId: 'chk_other'}, /checkout_id/],
    ['receipt cart_hash mismatch', {receiptCartHash: `sha256:${'f'.repeat(64)}`}, /cart_hash/],
    ['receipt payment_mandate_id mismatch', {receiptMandateId: 'pm_other'}, /payment_mandate_id/],
    ['receipt issuer mismatch', {receiptIssuer: 'https://evil.example/issuer'}, /issuer/],
    ['receipt audience mismatch', {receiptAudience: 'https://other.example/mcp'}, /audience/],
    ['receipt missing exp', {receiptExp: null}, /exp/],
  ] as const)('rejects %s on openCheckout even without a configured processorKeySource', async (_label, overrides, pattern) => {
    const artifacts = await buildArtifacts(overrides);
    const client = makeClient(artifacts);
    await expect(client.open(artifacts.checkoutId)).rejects.toMatchObject({
      name: LanePaymentsError.name,
      status: 502,
      message: expect.stringMatching(pattern),
    });
  });

  it.each([
    ['close checkout_id mismatch', {closeCheckoutId: 'chk_other'}, /checkout_id/],
    ['close order_id mismatch', {closeOrderId: 'ord_other'}, /order_id/],
    ['close cart_hash mismatch', {closeCartHash: `sha256:${'e'.repeat(64)}`}, /cart_hash/],
    ['settlement receipt cart_hash mismatch', {receiptCartHash: `sha256:${'e'.repeat(64)}`}, /cart_hash/],
    ['settlement receipt checkout_id mismatch', {receiptCheckoutId: 'chk_other'}, /checkout_id/],
    ['settlement receipt order_id mismatch', {receiptOrderId: 'ord_other'}, /order_id/],
    ['settlement receipt payment_mandate_id mismatch', {receiptMandateId: 'pm_other'}, /payment_mandate_id/],
  ] as const)('rejects %s on closeCheckout', async (_label, overrides, pattern) => {
    const artifacts = await buildArtifacts(overrides);
    const client = makeClient(artifacts);
    await expect(client.close(artifacts.checkoutId, 'ord_verify_1')).rejects.toMatchObject({
      name: LanePaymentsError.name,
      status: 502,
      message: expect.stringMatching(pattern),
    });
  });
});
