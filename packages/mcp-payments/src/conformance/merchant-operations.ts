/**
 * @file Merchant domain conformance checks for `CheckoutService`, `BillingService`, `IdentityService`,
 * `PaymentMethodService`, `DisputeService`, and `MandateSigningService`.
 */

import type {Cart as ProtoCart} from '@getonlane/mcp-payments-proto/processor/v1';
import {Cart} from '../catalog/cart.js';
import {FixedPrice} from '../catalog/prices.js';
import {lineFields} from '../catalog/products.js';
import {checkoutStateCodec, mandateKindCodec} from '../lib/proto.js';
import {parseUnsignedMandates, signMandates, signedMandatesToProto} from '../signer/signing-hook.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {
  CALLER,
  CALLER_ACTOR,
  CheckUnsupported,
  caseOf,
  expectThat,
  runCheck,
  type ConformanceContext,
  type Outcome,
} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

const linesOf = (res: Outcome): readonly {id: string; quantity: number}[] => {
  expectThat(res.outcome.case === 'cart', `the cart rpc answered ${caseOf(res)}`);
  return Cart.fromProto(res.outcome.value as ProtoCart).lineItems;
};

/** Runs `CheckoutService`, `BillingService`, `IdentityService`, `PaymentMethodService`, `DisputeService`, and `MandateSigningService` checks. */
export async function runMerchantOperationChecks(ctx: ConformanceContext): Promise<ConformanceCheck[]> {
  const results: ConformanceCheck[] = [];
  const {rpc, run, activeDeclared, resource, signer} = ctx;

  if (ctx.shouldInclude([SERVICE_IDS.cart, SERVICE_IDS.checkout])) {
    results.push(
      await runCheck('checkout.lifecycle', [SERVICE_IDS.cart, SERVICE_IDS.checkout], activeDeclared, async () => {
        const cartId = `conformance-checkout-${run}`;
        linesOf(
          await rpc.cart.addCartLine({
            cartId,
            caller: CALLER,
            ...lineFields({item: {id: 'a', title: 'Conformance line'}, price: new FixedPrice({amount_cents: 300})}),
          }),
        );
        const req = {
          cartId,
          caller: CALLER,
          ...(resource ? {resource: resource.href} : {}),
          ...(signer ? {clientSigning: true} : {}),
        };
        let opened = await rpc.checkout.openCheckout(req).catch((err: unknown) => {
          if (err instanceof LaneManagedApiError && err.code === 'unimplemented') {
            throw new CheckUnsupported('OpenCheckout answered unimplemented');
          }
          throw err;
        });
        if (signer && opened.outcome.case === 'signingRequired') {
          const prepared = parseUnsignedMandates(opened.outcome.value.mandates, 'conformance.open_checkout');
          const signedMandates = signedMandatesToProto(await signMandates(prepared, signer));
          opened = await rpc.checkout.openCheckout({...req, signedMandates});
        }
        expectThat(opened.outcome.case === 'paymentRequired', `OpenCheckout answered ${caseOf(opened)}`);
        if (opened.outcome.case !== 'paymentRequired') return;
        const checkoutId = opened.outcome.value.checkoutId;
        const read = await rpc.checkout.getCheckout({checkoutId, actor: CALLER_ACTOR});
        expectThat(read.outcome.case === 'read' && read.outcome.value.checkout?.checkoutId === checkoutId, `GetCheckout answered ${caseOf(read)}`);
        if (read.outcome.case === 'read' && read.outcome.value.checkout) {
          const state = checkoutStateCodec.fromProto(read.outcome.value.checkout.state, 'checkout.state');
          expectThat(state === 'awaiting_approval', `GetCheckout state was ${state}, expected awaiting_approval`);
        }
        const mandates = await rpc.checkout.listCheckoutMandates({checkoutId});
        expectThat(mandates.outcome.case === 'mandates' && mandates.outcome.value.mandates.length >= 1, `ListCheckoutMandates answered ${caseOf(mandates)}`);
        const graph = await rpc.checkout.getCheckoutMandateGraph({checkoutId});
        expectThat(graph.outcome.case === 'graph', `GetCheckoutMandateGraph answered ${caseOf(graph)}`);
        const pricingMissing = await rpc.checkout.updateCheckoutPricing({
          checkoutId: `chk_missing_${run}`,
          actor: CALLER_ACTOR,
          budgetCents: 1000n,
        });
        expectThat(pricingMissing.outcome.case === 'refusal', `UpdateCheckoutPricing for unknown checkout answered ${caseOf(pricingMissing)}`);
        const cancelled = await rpc.checkout.cancelCheckout({checkoutId, actor: CALLER_ACTOR, reason: 'conformance'});
        expectThat(cancelled.outcome.case === 'cancelled', `CancelCheckout answered ${caseOf(cancelled)}`);
        const missing = await rpc.checkout.getCheckout({checkoutId: `chk_missing_${run}`, actor: CALLER_ACTOR});
        expectThat(missing.outcome.case === 'read' && missing.outcome.value.checkout === undefined, `GetCheckout for missing checkout answered ${caseOf(missing)}`);
        const budgetReq = {
          cartId: `conformance-budget-${run}`,
          caller: CALLER,
          budgetCents: 2500n,
          predictedBudgetCents: 1000n,
          description: 'Conformance budget envelope',
          ...(resource ? {resource: resource.href} : {}),
          ...(signer ? {clientSigning: true} : {}),
        };
        let budgetOpened = await rpc.checkout.openCheckout(budgetReq);
        if (signer && budgetOpened.outcome.case === 'signingRequired') {
          const prepared = parseUnsignedMandates(budgetOpened.outcome.value.mandates, 'conformance.open_budget_checkout');
          const signedMandates = signedMandatesToProto(await signMandates(prepared, signer));
          budgetOpened = await rpc.checkout.openCheckout({...budgetReq, signedMandates});
        }
        expectThat(budgetOpened.outcome.case === 'paymentRequired', `budget-only OpenCheckout answered ${caseOf(budgetOpened)}`);
        if (budgetOpened.outcome.case === 'paymentRequired') {
          expectThat(budgetOpened.outcome.value.lineItems.length === 0, 'budget-only OpenCheckout should have zero line_items');
          expectThat(budgetOpened.outcome.value.maximumTotalCents === 2500n, `expected maximumTotalCents 2500, got ${budgetOpened.outcome.value.maximumTotalCents}`);
          expectThat(budgetOpened.outcome.value.predictedBudgetCents === 1000n, `expected predictedBudgetCents 1000, got ${budgetOpened.outcome.value.predictedBudgetCents}`);
          await rpc.checkout.cancelCheckout({checkoutId: budgetOpened.outcome.value.checkoutId, actor: CALLER_ACTOR, reason: 'conformance'});
        }
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.billing])) {
    results.push(
      await runCheck('billing.validation', [SERVICE_IDS.billing], activeDeclared, async () => {
        const missingId = `chk_missing_bill_${run}`;
        const emit = await rpc.billing.emitCharge({
          checkoutId: missingId,
          actor: CALLER_ACTOR,
          lineItemId: 'conformance-usage',
          amountCents: 100n,
          idempotencyKey: `bill_${run}`,
        });
        expectThat(emit.outcome.case === 'refusal', `EmitCharge for unknown checkout answered ${caseOf(emit)}`);
        const emptyBatch = await rpc.billing.emitCharges({charges: []});
        expectThat(emptyBatch.outcome.case === 'results' && emptyBatch.outcome.value.results.length === 0, `EmitCharges([]) answered ${caseOf(emptyBatch)}`);
        const batchMissing = await rpc.billing.emitCharges({
          charges: [{checkoutId: missingId, actor: CALLER_ACTOR, lineItemId: 'conformance-usage', amountCents: 100n, idempotencyKey: `bill_b_${run}`}],
        });
        expectThat(
          batchMissing.outcome.case === 'results' &&
            batchMissing.outcome.value.results.length === 1 &&
            batchMissing.outcome.value.results[0]!.outcome.case === 'refusal',
          `EmitCharges for unknown checkout answered ${caseOf(batchMissing)}`,
        );
        const sub = await rpc.billing.emitSubscription({
          checkoutId: missingId,
          actor: CALLER_ACTOR,
          lineItemId: 'conformance-plan',
          idempotencyKey: `sub_${run}`,
        });
        expectThat(sub.outcome.case === 'refusal', `EmitSubscription for unknown checkout answered ${caseOf(sub)}`);
        const cancelSub = await rpc.billing.cancelSubscription({checkoutId: missingId, actor: CALLER_ACTOR, lineItemId: 'conformance-plan'});
        expectThat(cancelSub.outcome.case === 'refusal', `CancelSubscription for unknown checkout answered ${caseOf(cancelSub)}`);
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.identity])) {
    results.push(
      await runCheck('identity.round_trip', [SERVICE_IDS.identity], activeDeclared, async () => {
        const missingBuyer = `sha256:${run.padEnd(64, 'a').slice(0, 64)}`;
        const list = await rpc.identity.listIdentities({limit: 10});
        expectThat(list.outcome.case === 'list', `ListIdentities answered ${caseOf(list)}`);
        const get = await rpc.identity.getIdentity({buyerId: missingBuyer});
        expectThat(caseOf(get) === 'refusal:not_found', `GetIdentity for unknown buyer answered ${caseOf(get)}`);
        const update = await rpc.identity.updateIdentity({buyerId: missingBuyer, metadata: {tier: 'conformance'}});
        expectThat(caseOf(update) === 'refusal:not_found', `UpdateIdentity for unknown buyer answered ${caseOf(update)}`);
        const hist = await rpc.identity.getIdentityHistory({buyerId: missingBuyer, limit: 5});
        expectThat(
          (hist.outcome.case === 'history' && hist.outcome.value.history.length === 0) || caseOf(hist) === 'refusal:not_found',
          `GetIdentityHistory for unknown buyer answered ${caseOf(hist)}`,
        );
        const cards = await rpc.identity.listIdentityPaymentMethods({buyerId: missingBuyer});
        expectThat(
          (cards.outcome.case === 'list' && cards.outcome.value.paymentMethods.length === 0) || caseOf(cards) === 'refusal:not_found',
          `ListIdentityPaymentMethods for unknown buyer answered ${caseOf(cards)}`,
        );
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.paymentMethod])) {
    results.push(
      await runCheck('payment_method.round_trip', [SERVICE_IDS.paymentMethod], activeDeclared, async () => {
        const list = await rpc.paymentMethod.listCustomerPaymentMethods({customerId: `cust_missing_${run}`});
        expectThat(list.outcome.case === 'list' && list.outcome.value.paymentMethods.length === 0, `ListCustomerPaymentMethods answered ${caseOf(list)}`);
        const detach = await rpc.paymentMethod.detachPaymentMethod({cardId: `card_missing_${run}`});
        expectThat(caseOf(detach) === 'refusal:not_found', `DetachPaymentMethod for unknown card answered ${caseOf(detach)}`);
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.dispute])) {
    results.push(
      await runCheck('dispute.validation', [SERVICE_IDS.dispute], activeDeclared, async () => {
        const missingId = `dsp_missing_${run}`;
        const badEvidence = await rpc.dispute.submitDisputeEvidence({disputeId: missingId, summary: 'Conformance check'});
        expectThat(caseOf(badEvidence) === 'refusal:invalid_request', `SubmitDisputeEvidence without evidence answered ${caseOf(badEvidence)}`);
        const missingSubmit = await rpc.dispute.submitDisputeEvidence({
          disputeId: missingId,
          summary: 'Conformance evidence',
          evidence: {content: {case: 'text', value: 'conformance-evidence'}},
        });
        expectThat(caseOf(missingSubmit) === 'refusal:not_found', `SubmitDisputeEvidence for unknown dispute answered ${caseOf(missingSubmit)}`);
        const missingAccept = await rpc.dispute.acceptDispute({disputeId: missingId, reason: 'conformance'});
        expectThat(caseOf(missingAccept) === 'refusal:not_found', `AcceptDispute for unknown dispute answered ${caseOf(missingAccept)}`);
      }),
    );
  }

  if (ctx.shouldInclude([SERVICE_IDS.mandateSigning])) {
    results.push(
      await runCheck('mandate_signing.round_trip', [SERVICE_IDS.mandateSigning], activeDeclared, async () => {
        const badKind = await rpc.mandateSigning.signMandate({kind: 0, claims: {}}).catch((err: unknown) => {
          if (err instanceof LaneManagedApiError && err.code === 'unimplemented') {
            throw new CheckUnsupported('SignMandate answered unimplemented');
          }
          throw err;
        });
        expectThat(caseOf(badKind) === 'refusal:invalid_request', `SignMandate with UNSPECIFIED kind answered ${caseOf(badKind)}`);
        const emptyClaims = await rpc.mandateSigning.signMandate({
          kind: mandateKindCodec.toProto('order_confirmation'),
          claims: {},
        });
        expectThat(caseOf(emptyClaims) === 'refusal:invalid_request', `SignMandate with empty claims answered ${caseOf(emptyClaims)}`);
        if (resource) {
          const now = Math.floor(Date.now() / 1000);
          const untrusted = await rpc.mandateSigning.signMandate({
            kind: mandateKindCodec.toProto('order_confirmation'),
            claims: {
              iss: 'https://untrusted-merchant.example/mcp',
              iat: now,
              checkout_id: `chk_sign_${run}`,
              order_id: `ord_sign_${run}`,
              cart_hash: `sha256:${'a'.repeat(64)}`,
              payment_mandate_id: `pm_sign_${run}`,
            },
          });
          expectThat(caseOf(untrusted) === 'refusal:invalid_request', `SignMandate for untrusted iss answered ${caseOf(untrusted)}`);
          const signed = await rpc.mandateSigning
            .signMandate({
              kind: mandateKindCodec.toProto('order_confirmation'),
              claims: {
                iss: resource.href,
                iat: now,
                checkout_id: `chk_sign_${run}`,
                order_id: `ord_sign_${run}`,
                cart_hash: `sha256:${'a'.repeat(64)}`,
                payment_mandate_id: `pm_sign_${run}`,
              },
            })
            .catch((err: unknown) => {
              if (err instanceof LaneManagedApiError && err.code === 'unimplemented') {
                throw new CheckUnsupported('SignMandate has no managed signing key configured');
              }
              throw err;
            });
          expectThat(signed.outcome.case === 'signed' && signed.outcome.value.jws.split('.').length === 3, `SignMandate answered ${caseOf(signed)}`);
        }
      }),
    );
  }

  return results;
}
