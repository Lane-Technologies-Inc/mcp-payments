/**
 * @file Wallet domain conformance checks for `WalletService` approval lookup, JWS/cart-hash tamper refusal,
 * checkout decline, and closed-session locking.
 */

import {generateLaneKeyPair} from '../lib/crypto.js';
import {checkoutSessionStatusCodec, paymentMethodRailCodec} from '../lib/proto.js';
import {
  caseOf,
  expectThat,
  runCheck,
  signedCartMandate,
  signedOpenPaymentMandate,
  type ConformanceContext,
} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

const NEEDS = [SERVICE_IDS.processorSession, SERVICE_IDS.wallet] as const;

/** Runs `WalletService` conformance checks (`wallet.decline_and_tamper`). */
export async function runWalletChecks(ctx: ConformanceContext): Promise<ConformanceCheck[]> {
  if (!ctx.shouldInclude(NEEDS)) return [];
  const {rpc, run, activeDeclared, firstSigningKey, merchantResource, processorIssuer, options} = ctx;

  return [
    await runCheck('wallet.decline_and_tamper', NEEDS, activeDeclared, async () => {
      const missing = await rpc.wallet.getApprovalCheckout({checkoutId: `chk_wallet_missing_${run}`});
      expectThat(caseOf(missing) === 'refusal:not_found', `GetApprovalCheckout for unknown checkout answered ${caseOf(missing)}`);

      const merchantKey = firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-wd-m-${run}`}));
      const walletKey = options.walletKey ?? (await generateLaneKeyPair({kid: `conf-wd-w-${run}`}));
      const checkoutId = `chk_conf_decline_${run}`;
      const {jws: cartMandateJws} = await signedCartMandate(merchantKey, {checkoutId, resource: merchantResource, processorIssuer});
      const created = await rpc.processorSession.createSession({
        checkoutId,
        cartMandateJws,
        paymentMethods: [paymentMethodRailCodec.toProto('wallet')],
      });
      expectThat(created.outcome.case === 'session', `CreateSession for wallet decline answered ${caseOf(created)}`);

      const badJws = await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws: 'not-a-jws'});
      expectThat(caseOf(badJws) === 'refusal:invalid_request', `AcceptPaymentMandate with malformed JWS answered ${caseOf(badJws)}`);

      const wrongHash = await signedOpenPaymentMandate(walletKey, {
        checkoutId,
        processorIssuer,
        merchantResource,
        cartHash: `sha256:${'0'.repeat(64)}`,
        mandateJti: `opm_bad_${run}`,
        budgetCents: 500,
      });
      const tampered = await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws: wrongHash});
      expectThat(caseOf(tampered) === 'refusal:ap2_cart_hash_mismatch', `AcceptPaymentMandate with wrong cart_hash answered ${caseOf(tampered)}`);

      const declined = await rpc.wallet.declineCheckout({checkoutId, reason: 'buyer declined'});
      expectThat(declined.outcome.case === 'declined' && declined.outcome.value.checkoutId === checkoutId, `DeclineCheckout answered ${caseOf(declined)}`);

      const secondDecline = await rpc.wallet.declineCheckout({checkoutId});
      expectThat(caseOf(secondDecline) === 'refusal:ap2_checkout_closed', `DeclineCheckout on declined session answered ${caseOf(secondDecline)}`);

      const afterDecline = await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws: wrongHash});
      expectThat(caseOf(afterDecline) === 'refusal:ap2_checkout_closed', `AcceptPaymentMandate on declined session answered ${caseOf(afterDecline)}`);

      const read = await rpc.processorSession.getSession({checkoutId});
      expectThat(
        read.outcome.case === 'read' &&
          read.outcome.value.session !== undefined &&
          checkoutSessionStatusCodec.fromProto(read.outcome.value.session.status, 'session.status') === 'declined',
        'GetSession did not report declined after DeclineCheckout',
      );
    }),
  ];
}
