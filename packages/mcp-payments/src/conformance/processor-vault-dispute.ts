/**
 * @file Payment processor domain conformance checks for `BuyerVaultService` card tokenization/detachment and
 * `ProcessorDisputeService` proof-hash attribution and concession.
 */

import {computeProofHash} from '../checkout/delivery.js';
import {generateLaneKeyPair} from '../lib/crypto.js';
import {attributionStatusCodec, disputeEvidenceStatusCodec} from '../lib/proto.js';
import {signJws} from '../mandates/mandate.js';
import {OrderConfirmationMandate} from '../mandates/receipts.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {
  CheckUnsupported,
  caseOf,
  expectThat,
  runCheck,
  signedCartMandate,
  signedOpenPaymentMandate,
  type ConformanceContext,
} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

/** Runs `BuyerVaultService` and `ProcessorDisputeService` conformance checks. */
export async function runProcessorVaultDisputeChecks(ctx: ConformanceContext): Promise<ConformanceCheck[]> {
  const results: ConformanceCheck[] = [];
  const {rpc, run, activeDeclared, firstSigningKey, merchantResource, processorIssuer, options} = ctx;

  if (ctx.shouldInclude([SERVICE_IDS.buyerVault])) {
    results.push(
      await runCheck('buyer_vault.round_trip', [SERVICE_IDS.buyerVault], activeDeclared, async () => {
        const buyerId = `sha256:${run.padEnd(64, 'b').slice(0, 64)}`;
        const empty = await rpc.buyerVault.listBuyerPaymentMethods({buyerId});
        expectThat(empty.outcome.case === 'list' && empty.outcome.value.paymentMethods.length === 0, `initial ListBuyerPaymentMethods answered ${caseOf(empty)}`);
        const vaulted = await rpc.buyerVault
          .vaultBuyerPaymentMethod({
            buyerId,
            source: {
              case: 'fromToken',
              value: {
                paymentMethodToken: `tok_conf_${run}`,
                cardFingerprint: `fp_conf_${run}`,
                brand: 'visa',
                last4: '4242',
                expMonth: 12,
                expYear: 2030,
                label: 'Conformance',
              },
            },
          })
          .catch((err: unknown) => {
            if (err instanceof LaneManagedApiError && err.code === 'unimplemented') {
              throw new CheckUnsupported('VaultBuyerPaymentMethod answered unimplemented');
            }
            throw err;
          });
        expectThat(vaulted.outcome.case === 'vaulted' && vaulted.outcome.value.paymentMethod !== undefined, `VaultBuyerPaymentMethod answered ${caseOf(vaulted)}`);
        if (vaulted.outcome.case !== 'vaulted' || !vaulted.outcome.value.paymentMethod) return;
        const card = vaulted.outcome.value.paymentMethod;
        expectThat(card.cardId.length > 0 && card.last4 === '4242' && card.brand === 'visa', 'VaultBuyerPaymentMethod did not return masked SavedCard');
        const listed = await rpc.buyerVault.listBuyerPaymentMethods({buyerId});
        expectThat(
          listed.outcome.case === 'list' && listed.outcome.value.paymentMethods.some((c) => c.cardId === card.cardId && c.last4 === '4242'),
          'ListBuyerPaymentMethods did not include the vaulted card',
        );
        const detached = await rpc.buyerVault.detachBuyerPaymentMethod({cardId: card.cardId});
        expectThat(detached.outcome.case === 'detached', `DetachBuyerPaymentMethod answered ${caseOf(detached)}`);
        const afterDetach = await rpc.buyerVault.listBuyerPaymentMethods({buyerId});
        expectThat(
          afterDetach.outcome.case === 'list' && !afterDetach.outcome.value.paymentMethods.some((c) => c.cardId === card.cardId),
          'ListBuyerPaymentMethods still listed a detached card',
        );
        const repeatDetach = await rpc.buyerVault.detachBuyerPaymentMethod({cardId: card.cardId});
        expectThat(caseOf(repeatDetach) === 'refusal:not_found', `detaching an unknown card answered ${caseOf(repeatDetach)}`);
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.processorDispute])) {
    results.push(
      await runCheck('processor_dispute.validation', [SERVICE_IDS.processorDispute], activeDeclared, async () => {
        const missingId = `dsp_proc_missing_${run}`;
        const badSummary = await rpc.processorDispute.contestDispute({
          disputeId: missingId,
          summary: '',
          evidence: {content: {case: 'text', value: 'x'}},
        });
        expectThat(caseOf(badSummary) === 'refusal:invalid_request', `ContestDispute with empty summary answered ${caseOf(badSummary)}`);
        const missingEvidence = await rpc.processorDispute.contestDispute({disputeId: missingId, summary: 'Conformance'});
        expectThat(caseOf(missingEvidence) === 'refusal:invalid_request', `ContestDispute without evidence answered ${caseOf(missingEvidence)}`);
        const missingContest = await rpc.processorDispute.contestDispute({
          disputeId: missingId,
          summary: 'Conformance evidence',
          evidence: {content: {case: 'text', value: 'conformance-evidence'}},
        });
        expectThat(caseOf(missingContest) === 'refusal:not_found', `ContestDispute for unknown dispute answered ${caseOf(missingContest)}`);
        const missingConcede = await rpc.processorDispute.concedeDispute({disputeId: missingId, reason: 'conformance'});
        expectThat(caseOf(missingConcede) === 'refusal:not_found', `ConcedeDispute for unknown dispute answered ${caseOf(missingConcede)}`);

        if (options.openDispute && activeDeclared.has(SERVICE_IDS.processorSession) && activeDeclared.has(SERVICE_IDS.wallet)) {
          const merchantKey = firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-dsp-m-${run}`}));
          const walletKey = options.walletKey ?? (await generateLaneKeyPair({kid: `conf-dsp-w-${run}`}));
          const checkoutId = `chk_conf_dsp_${run}`;
          const {cart, jws: cartMandateJws} = await signedCartMandate(merchantKey, {checkoutId, resource: merchantResource, processorIssuer});
          const created = await rpc.processorSession.createSession({checkoutId, cartMandateJws});
          expectThat(created.outcome.case === 'session', `CreateSession for dispute check answered ${caseOf(created)}`);
          const mandateJti = `opm_dsp_${run}`;
          const pmJws = await signedOpenPaymentMandate(walletKey, {
            checkoutId,
            processorIssuer,
            merchantResource,
            cartHash: cart.cart_hash,
            mandateJti,
            budgetCents: 500,
          });
          const accepted = await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws: pmJws, idempotencyKey: `acc_dsp_${run}`});
          expectThat(accepted.outcome.case === 'accepted', `AcceptPaymentMandate for dispute check answered ${caseOf(accepted)}`);
          const deliverable = `conformance-deliverable-${run}`;
          const proofHash = computeProofHash(deliverable);
          const now = Math.floor(Date.now() / 1000);
          const order = new OrderConfirmationMandate({
            iss: merchantResource.href,
            iat: now,
            jti: `ord_dsp_${run}`,
            order_id: `ord_dsp_${run}`,
            checkout_id: checkoutId,
            cart_hash: cart.cart_hash,
            payment_mandate_id: mandateJti,
            proof_hash: proofHash,
          });
          const closed = await rpc.processorSession.closeSession({
            checkoutId,
            orderId: `ord_dsp_${run}`,
            orderConfirmationJws: await signJws(merchantKey, order),
          });
          expectThat(closed.outcome.case === 'closed', `CloseSession for dispute check answered ${caseOf(closed)}`);

          const disputeId = await options.openDispute(checkoutId);
          const verified = await rpc.processorDispute.contestDispute({
            disputeId,
            idempotencyKey: `dsp_v_${run}`,
            summary: 'Delivered conformance payload.',
            evidence: {content: {case: 'text', value: deliverable}},
          });
          expectThat(verified.outcome.case === 'receipt', `ContestDispute with matching evidence answered ${caseOf(verified)}`);
          if (verified.outcome.case === 'receipt') {
            expectThat(disputeEvidenceStatusCodec.fromProto(verified.outcome.value.status, 'receipt.status') === 'submitted', 'ContestDispute status was not submitted');
            expectThat(
              attributionStatusCodec.fromProto(verified.outcome.value.attributionStatus, 'receipt.attribution_status') === 'verified',
              'ContestDispute did not verify matching proof_hash',
            );
            expectThat(verified.outcome.value.submittedProofHash === proofHash, 'ContestDispute submittedProofHash mismatch');
          }
          const mismatch = await rpc.processorDispute.contestDispute({
            disputeId,
            idempotencyKey: `dsp_m_${run}`,
            summary: 'Tampered payload.',
            evidence: {content: {case: 'text', value: 'wrong-deliverable'}},
          });
          expectThat(
            mismatch.outcome.case === 'receipt' &&
              attributionStatusCodec.fromProto(mismatch.outcome.value.attributionStatus, 'receipt.attribution_status') === 'mismatch',
            'ContestDispute did not flag mismatched proof_hash',
          );
          const conceded = await rpc.processorDispute.concedeDispute({disputeId, idempotencyKey: `dsp_c_${run}`, reason: 'conformance'});
          expectThat(
            conceded.outcome.case === 'receipt' &&
              disputeEvidenceStatusCodec.fromProto(conceded.outcome.value.status, 'receipt.status') === 'accepted',
            `ConcedeDispute answered ${caseOf(conceded)}`,
          );
        }
      }),
    );
  }

  return results;
}
