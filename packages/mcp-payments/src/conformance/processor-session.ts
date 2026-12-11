/**
 * @file Payment processor domain conformance checks for `ProcessorSessionService` lifecycle and cart immutability.
 */

import {DiscountPrice, FixedPrice} from '../catalog/prices.js';
import {generateLaneKeyPair} from '../lib/crypto.js';
import {checkoutSessionStatusCodec, paymentMethodRailCodec} from '../lib/proto.js';
import {caseOf, expectThat, runCheck, signedCartMandate, type ConformanceContext} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

/** Runs `ProcessorSessionService` conformance checks (`processor.session_round_trip` and `processor.cart_immutability`). */
export async function runProcessorSessionChecks(ctx: ConformanceContext): Promise<ConformanceCheck[]> {
  const results: ConformanceCheck[] = [];
  const {rpc, run, activeDeclared, firstSigningKey, merchantResource, processorIssuer} = ctx;

  if (!ctx.shouldInclude([SERVICE_IDS.processorSession])) return results;

  results.push(
    await runCheck('processor.session_round_trip', [SERVICE_IDS.processorSession], activeDeclared, async () => {
      const merchantKey = firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-m-${run}`}));
      const checkoutId = `chk_conf_sess_${run}`;
      const {jws} = await signedCartMandate(merchantKey, {checkoutId, resource: merchantResource, processorIssuer});
      const walletRail = paymentMethodRailCodec.toProto('wallet');
      const created = await rpc.processorSession.createSession({checkoutId, cartMandateJws: jws, paymentMethods: [walletRail]});
      expectThat(created.outcome.case === 'session', `CreateSession answered ${caseOf(created)}`);
      if (created.outcome.case !== 'session') return;
      expectThat(created.outcome.value.checkoutId === checkoutId, 'CreateSession echoed a different checkoutId');
      const createdStatus = checkoutSessionStatusCodec.fromProto(created.outcome.value.status, 'session.status');
      expectThat(createdStatus === 'awaiting_approval', `CreateSession status was ${createdStatus}`);
      const read = await rpc.processorSession.getSession({checkoutId});
      expectThat(read.outcome.case === 'read' && read.outcome.value.session?.checkoutId === checkoutId, `GetSession answered ${caseOf(read)}`);
      const sessionCards = await rpc.processorSession.listSessionPaymentMethods({checkoutId});
      expectThat(sessionCards.outcome.case === 'list', `ListSessionPaymentMethods answered ${caseOf(sessionCards)}`);
      const cancelled = await rpc.processorSession.cancelSession({checkoutId, reason: 'conformance'});
      expectThat(cancelled.outcome.case === 'cancelled', `CancelSession answered ${caseOf(cancelled)}`);
      const after = await rpc.processorSession.getSession({checkoutId});
      expectThat(
        after.outcome.case === 'read' &&
          after.outcome.value.session !== undefined &&
          checkoutSessionStatusCodec.fromProto(after.outcome.value.session.status, 'session.status') === 'cancelled',
        'session was not cancelled after CancelSession',
      );
      const updateMissing = await rpc.processorSession.updateSessionPricing({checkoutId: `chk_conf_missing_${run}`, requestedBudgetCents: 1000n});
      expectThat(updateMissing.outcome.case === 'refusal', `UpdateSessionPricing for unknown checkout answered ${caseOf(updateMissing)}`);
      const missing = await rpc.processorSession.getSession({checkoutId: `chk_conf_missing_${run}`});
      expectThat(missing.outcome.case === 'read' && missing.outcome.value.session === undefined, `GetSession for unknown checkout answered ${caseOf(missing)}`);
    }),
  );

  results.push(
    await runCheck('processor.cart_immutability', [SERVICE_IDS.processorSession], activeDeclared, async () => {
      const merchantKey = firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-imm-${run}`}));
      const checkoutId = `chk_conf_imm_${run}`;
      const {jws} = await signedCartMandate(merchantKey, {checkoutId, resource: merchantResource, processorIssuer, quoteCents: 500});
      const walletRail = paymentMethodRailCodec.toProto('wallet');
      const first = await rpc.processorSession.createSession({checkoutId, cartMandateJws: jws, paymentMethods: [walletRail]});
      expectThat(first.outcome.case === 'session', `CreateSession answered ${caseOf(first)}`);

      const replaySame = await rpc.processorSession.createSession({checkoutId, cartMandateJws: jws, paymentMethods: [walletRail]});
      expectThat(
        replaySame.outcome.case === 'session' && replaySame.outcome.value.checkoutId === checkoutId,
        `idempotent CreateSession answered ${caseOf(replaySame)}`,
      );

      const swapped = await signedCartMandate(merchantKey, {checkoutId, resource: merchantResource, processorIssuer, quoteCents: 9900});
      const swapRes = await rpc.processorSession.createSession({checkoutId, cartMandateJws: swapped.jws, paymentMethods: [walletRail]});
      expectThat(caseOf(swapRes) === 'refusal:ap2_cart_frozen', `swapping cart for an existing checkoutId answered ${caseOf(swapRes)}`);

      const forgedCheckoutId = `chk_conf_forged_${run}`;
      const forged = await signedCartMandate(merchantKey, {
        checkoutId: forgedCheckoutId,
        resource: merchantResource,
        processorIssuer,
        cartHashOverride: `sha256:${'f'.repeat(64)}`,
      });
      const forgedRes = await rpc.processorSession.createSession({checkoutId: forgedCheckoutId, cartMandateJws: forged.jws});
      expectThat(caseOf(forgedRes) === 'refusal:ap2_cart_hash_mismatch', `forged cart_hash answered ${caseOf(forgedRes)}`);

      const badTotalCheckoutId = `chk_conf_total_${run}`;
      const badTotal = await signedCartMandate(merchantKey, {
        checkoutId: badTotalCheckoutId,
        resource: merchantResource,
        processorIssuer,
        quoteCents: 500,
        maximumTotalCents: 100,
      });
      const badTotalRes = await rpc.processorSession.createSession({checkoutId: badTotalCheckoutId, cartMandateJws: badTotal.jws});
      expectThat(caseOf(badTotalRes) === 'refusal:invalid_request', `mismatched maximum_total_cents answered ${caseOf(badTotalRes)}`);

      const zeroBudgetCheckoutId = `chk_conf_zero_budget_${run}`;
      const zeroBudget = await signedCartMandate(merchantKey, {
        checkoutId: zeroBudgetCheckoutId,
        resource: merchantResource,
        processorIssuer,
        lineItems: [],
        maximumTotalCents: 0,
        predictedBudgetCents: 0,
      });
      const zeroBudgetRes = await rpc.processorSession.createSession({checkoutId: zeroBudgetCheckoutId, cartMandateJws: zeroBudget.jws});
      expectThat(caseOf(zeroBudgetRes) === 'refusal:invalid_request', `zero-budget empty cart answered ${caseOf(zeroBudgetRes)}`);

      const orphanDiscountCheckoutId = `chk_conf_disc_${run}`;
      const orphanDiscount = await signedCartMandate(merchantKey, {
        checkoutId: orphanDiscountCheckoutId,
        resource: merchantResource,
        processorIssuer,
        maximumTotalCents: 100,
        lineItems: [
          {id: 'item', version: 1, title: 'Item', quantity: 1, price: new FixedPrice({amount_cents: 200})},
          {
            id: 'promo',
            version: 1,
            title: 'Orphan Promo',
            quantity: 1,
            applies_to_id: 'missing-target',
            price: new DiscountPrice({amount_cents: -100}),
          },
        ],
      });
      const orphanRes = await rpc.processorSession.createSession({checkoutId: orphanDiscountCheckoutId, cartMandateJws: orphanDiscount.jws});
      expectThat(caseOf(orphanRes) === 'refusal:invalid_request', `orphan discount target answered ${caseOf(orphanRes)}`);

      await rpc.processorSession.cancelSession({checkoutId, reason: 'conformance'});
    }),
  );

  return results;
}
