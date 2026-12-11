/**
 * @file Payment processor domain conformance checks for end-to-end wallet approval, metered usage charges, order
 * settlement rollups, final settlement receipts, recurring subscriptions, budget-only checkouts, and standalone
 * reauthorization handshakes.
 */

import {DiscountPrice, FixedPrice, RecurringPrice, VariablePrice, type LineItem} from '../catalog/prices.js';
import {computeProofHash} from '../checkout/delivery.js';
import {generateLaneKeyPair} from '../lib/crypto.js';
import {checkoutSessionStatusCodec, paymentMethodRailCodec, subscriptionStatusCodec} from '../lib/proto.js';
import {signJws} from '../mandates/mandate.js';
import {
  ChargeReceipt,
  DeliveryAttestationMandate,
  OrderConfirmationMandate,
  PaymentReceiptMandate,
  computeOrderChargesHash,
  computeOrderRollup,
} from '../mandates/receipts.js';
import {
  caseOf,
  expectThat,
  runCheck,
  signedCartMandate,
  signedOpenPaymentMandate,
  type ConformanceContext,
} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

const NEEDS = [SERVICE_IDS.processorSession, SERVICE_IDS.processorBilling, SERVICE_IDS.wallet] as const;

/** Runs `processor.wallet_approval_and_charge`, `processor.subscription_lifecycle`, and `processor.budget_only_and_reauthorization` checks. */
export async function runProcessorBillingChecks(ctx: ConformanceContext): Promise<ConformanceCheck[]> {
  const results: ConformanceCheck[] = [];
  const {rpc, run, activeDeclared, firstSigningKey, merchantResource, processorIssuer, options} = ctx;

  if (!ctx.shouldInclude(NEEDS)) return results;

  results.push(
    await runCheck('processor.wallet_approval_and_charge', NEEDS, activeDeclared, async () => {
      const merchantKey = firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-m-${run}`}));
      const walletKey = options.walletKey ?? (await generateLaneKeyPair({kid: `conf-w-${run}`}));
      const checkoutId = `chk_conf_pay_${run}`;
      const ratedItems: readonly LineItem[] = [
        {
          id: 'conformance-usage',
          version: 1,
          title: 'Conformance Usage',
          quantity: 1,
          price: new VariablePrice({
            billing_terms: '$0.20 per GPU minute',
            quote_cents: 500,
            rate: {unit: 'gpu_minute', unit_price_cents: 20},
          }),
        },
        {
          id: 'conformance-promo',
          version: 1,
          title: 'Conformance Credit',
          quantity: 1,
          applies_to_id: 'conformance-usage',
          price: new DiscountPrice({amount_cents: -100}),
        },
      ];
      const {cart, jws: cartMandateJws} = await signedCartMandate(merchantKey, {
        checkoutId,
        resource: merchantResource,
        processorIssuer,
        maximumTotalCents: 400,
        lineItems: ratedItems,
      });
      const created = await rpc.processorSession.createSession({
        checkoutId,
        cartMandateJws,
        paymentMethods: [paymentMethodRailCodec.toProto('wallet')],
      });
      expectThat(created.outcome.case === 'session', `CreateSession answered ${caseOf(created)}`);

      const approval = await rpc.wallet.getApprovalCheckout({checkoutId});
      expectThat(approval.outcome.case === 'checkout', `GetApprovalCheckout answered ${caseOf(approval)}`);
      if (approval.outcome.case !== 'checkout') return;
      expectThat(approval.outcome.value.cartHash === cart.cart_hash, 'GetApprovalCheckout cart_hash did not match CartMandate');
      const usageLine = approval.outcome.value.lineItems.find((l) => l.id === 'conformance-usage');
      expectThat(
        usageLine?.price?.type.case === 'variable' &&
          usageLine.price.type.value.rate?.unit === 'gpu_minute' &&
          usageLine.price.type.value.rate.unitPriceCents === 20n,
        'GetApprovalCheckout did not preserve VariablePrice.rate on the line item',
      );

      const now = Math.floor(Date.now() / 1000);
      const mandateJti = `opm_conf_${run}`;
      const paymentMandateJws = await signedOpenPaymentMandate(walletKey, {
        checkoutId,
        processorIssuer,
        merchantResource,
        cartHash: cart.cart_hash,
        mandateJti,
        budgetCents: 500,
      });
      const acceptKey = `acc_${run}`;
      const accepted = await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws, idempotencyKey: acceptKey});
      expectThat(accepted.outcome.case === 'accepted', `AcceptPaymentMandate answered ${caseOf(accepted)}`);
      if (accepted.outcome.case !== 'accepted') return;
      expectThat(accepted.outcome.value.paymentReceiptJws.length > 0, 'AcceptPaymentMandate returned an empty payment_receipt_jws');
      const acceptedAgain = await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws, idempotencyKey: acceptKey});
      expectThat(
        acceptedAgain.outcome.case === 'accepted' && acceptedAgain.outcome.value.paymentId === accepted.outcome.value.paymentId,
        `idempotent AcceptPaymentMandate answered ${caseOf(acceptedAgain)}`,
      );

      const read = await rpc.processorSession.getSession({checkoutId});
      expectThat(
        read.outcome.case === 'read' &&
          read.outcome.value.session !== undefined &&
          checkoutSessionStatusCodec.fromProto(read.outcome.value.session.status, 'session.status') === 'authorized',
        'GetSession did not report authorized after AcceptPaymentMandate',
      );

      const foreignKey = `chg_foreign_${run}`;
      const foreignReceipt = new ChargeReceipt({
        iss: merchantResource.href,
        jti: `rcp_foreign_${run}`,
        iat: now,
        checkout_id: checkoutId,
        payment_mandate_id: mandateJti,
        idempotency_key: foreignKey,
        line_item_id: 'not-in-signed-cart',
        amount_cents: 10,
      });
      const foreignCharge = await rpc.processorBilling.recordCharge({
        checkoutId,
        idempotencyKey: foreignKey,
        chargeReceiptJws: await signJws(merchantKey, foreignReceipt),
      });
      expectThat(caseOf(foreignCharge) === 'refusal:ap2_charge_invalid', `charge for unapproved line item answered ${caseOf(foreignCharge)}`);

      const missingUsageKey = `chg_nousage_${run}`;
      const missingUsageReceipt = new ChargeReceipt({
        iss: merchantResource.href,
        jti: `rcp_nousage_${run}`,
        iat: now,
        checkout_id: checkoutId,
        payment_mandate_id: mandateJti,
        idempotency_key: missingUsageKey,
        line_item_id: 'conformance-usage',
        amount_cents: 100,
      });
      const missingUsageCharge = await rpc.processorBilling.recordCharge({
        checkoutId,
        idempotencyKey: missingUsageKey,
        chargeReceiptJws: await signJws(merchantKey, missingUsageReceipt),
      });
      expectThat(caseOf(missingUsageCharge) === 'refusal:ap2_charge_invalid', `rated charge without usage answered ${caseOf(missingUsageCharge)}`);

      const wrongUnitKey = `chg_unit_${run}`;
      const wrongUnitReceipt = new ChargeReceipt({
        iss: merchantResource.href,
        jti: `rcp_unit_${run}`,
        iat: now,
        checkout_id: checkoutId,
        payment_mandate_id: mandateJti,
        idempotency_key: wrongUnitKey,
        line_item_id: 'conformance-usage',
        amount_cents: 100,
        usage: {quantity: '10', unit: 'token'},
        discount_cents: -100,
      });
      const wrongUnitCharge = await rpc.processorBilling.recordCharge({
        checkoutId,
        idempotencyKey: wrongUnitKey,
        chargeReceiptJws: await signJws(merchantKey, wrongUnitReceipt),
      });
      expectThat(caseOf(wrongUnitCharge) === 'refusal:ap2_charge_invalid', `rated charge with wrong unit answered ${caseOf(wrongUnitCharge)}`);

      const badRateKey = `chg_rate_${run}`;
      const badRateReceipt = new ChargeReceipt({
        iss: merchantResource.href,
        jti: `rcp_rate_${run}`,
        iat: now,
        checkout_id: checkoutId,
        payment_mandate_id: mandateJti,
        idempotency_key: badRateKey,
        line_item_id: 'conformance-usage',
        amount_cents: 200,
        usage: {quantity: '10', unit: 'gpu_minute'},
      });
      const badRateCharge = await rpc.processorBilling.recordCharge({
        checkoutId,
        idempotencyKey: badRateKey,
        chargeReceiptJws: await signJws(merchantKey, badRateReceipt),
      });
      expectThat(caseOf(badRateCharge) === 'refusal:ap2_charge_invalid', `rated charge ignoring discount answered ${caseOf(badRateCharge)}`);

      const chargeKey = `chg_conf_${run}`;
      const receipt = new ChargeReceipt({
        iss: merchantResource.href,
        jti: `rcp_conf_${run}`,
        iat: now,
        checkout_id: checkoutId,
        payment_mandate_id: mandateJti,
        idempotency_key: chargeKey,
        line_item_id: 'conformance-usage',
        amount_cents: 100,
        usage: {quantity: '10', unit: 'gpu_minute'},
        discount_cents: -100,
      });
      const chargeReceiptJws = await signJws(merchantKey, receipt);
      const firstCharge = await rpc.processorBilling.recordCharge({checkoutId, idempotencyKey: chargeKey, chargeReceiptJws});
      expectThat(firstCharge.outcome.case === 'recorded' && !firstCharge.outcome.value.duplicate, `first RecordCharge answered ${caseOf(firstCharge)}`);
      const repeatCharge = await rpc.processorBilling.recordCharge({checkoutId, idempotencyKey: chargeKey, chargeReceiptJws});
      expectThat(repeatCharge.outcome.case === 'recorded' && repeatCharge.outcome.value.duplicate, 'repeat RecordCharge did not report duplicate');

      const overKey = `chg_over_${run}`;
      const overReceipt = new ChargeReceipt({
        iss: merchantResource.href,
        jti: `rcp_over_${run}`,
        iat: now,
        checkout_id: checkoutId,
        payment_mandate_id: mandateJti,
        idempotency_key: overKey,
        line_item_id: 'conformance-usage',
        amount_cents: 600,
        usage: {quantity: '30', unit: 'gpu_minute'},
      });
      const overCharge = await rpc.processorBilling.recordCharge({
        checkoutId,
        idempotencyKey: overKey,
        chargeReceiptJws: await signJws(merchantKey, overReceipt),
      });
      expectThat(overCharge.outcome.case === 'reauthorizationRequired', `over-budget RecordCharge answered ${caseOf(overCharge)}`);

      const orderId = `ord_${run}`;
      const badOrder = new OrderConfirmationMandate({
        iss: merchantResource.href,
        iat: now,
        jti: `ord_bad_${run}`,
        order_id: orderId,
        checkout_id: checkoutId,
        cart_hash: `sha256:${'e'.repeat(64)}`,
        payment_mandate_id: mandateJti,
      });
      const badClose = await rpc.processorSession.closeSession({
        checkoutId,
        orderId,
        orderConfirmationJws: await signJws(merchantKey, badOrder),
      });
      expectThat(caseOf(badClose) === 'refusal:ap2_cart_hash_mismatch', `CloseSession with wrong cart_hash answered ${caseOf(badClose)}`);

      const wrongTotals = [
        {
          line_item_id: 'conformance-usage',
          gross_cents: 999,
          discount_cents: 0,
          amount_cents: 999,
          charge_count: 1,
          charge_receipt_ids: [receipt.id],
        },
      ];
      const mismatchOrder = new OrderConfirmationMandate({
        iss: merchantResource.href,
        iat: now,
        jti: `ord_mismatch_${run}`,
        order_id: orderId,
        checkout_id: checkoutId,
        cart_hash: cart.cart_hash,
        payment_mandate_id: mandateJti,
        final_total_cents: 999,
        line_totals: wrongTotals,
        charges_hash: computeOrderChargesHash({final_total_cents: 999, line_totals: wrongTotals}),
      });
      const mismatchClose = await rpc.processorSession.closeSession({
        checkoutId,
        orderId,
        orderConfirmationJws: await signJws(merchantKey, mismatchOrder),
      });
      expectThat(caseOf(mismatchClose) === 'refusal:ap2_charge_invalid', `CloseSession with mismatched final_total_cents answered ${caseOf(mismatchClose)}`);

      const rollup = computeOrderRollup(cart.line_items, [receipt]);
      const order = new OrderConfirmationMandate({
        iss: merchantResource.href,
        iat: now,
        jti: `ord_conf_${run}`,
        order_id: orderId,
        checkout_id: checkoutId,
        cart_hash: cart.cart_hash,
        payment_mandate_id: mandateJti,
        ...rollup,
      });
      const orderConfirmationJws = await signJws(merchantKey, order);
      const closed = await rpc.processorSession.closeSession({checkoutId, orderId, orderConfirmationJws});
      expectThat(closed.outcome.case === 'closed', `CloseSession answered ${caseOf(closed)}`);
      if (closed.outcome.case === 'closed') {
        if (closed.outcome.value.settledAmountCents !== undefined) {
          expectThat(
            closed.outcome.value.settledAmountCents === 100n,
            `CloseSession settled_amount_cents was ${String(closed.outcome.value.settledAmountCents)}, expected 100`,
          );
        }
        if (closed.outcome.value.paymentReceiptJws) {
          const settledReceipt = PaymentReceiptMandate.fromJws(closed.outcome.value.paymentReceiptJws);
          expectThat(
            settledReceipt.payment_status.status === 'funds_settled' && settledReceipt.amount?.value === 100,
            'CloseSession settlement receipt did not report funds_settled for 100 cents',
          );
        }
      }

      const badDelivery = new DeliveryAttestationMandate({
        iss: merchantResource.href,
        iat: now,
        jti: `dlv_bad_${run}`,
        order_id: orderId,
        checkout_id: checkoutId,
        cart_hash: `sha256:${'d'.repeat(64)}`,
        proof_hash: computeProofHash('tampered-delivery'),
      });
      const badReceipt = await rpc.processorSession.updateSessionReceipt({
        checkoutId,
        deliveryAttestationJws: await signJws(merchantKey, badDelivery),
      });
      expectThat(caseOf(badReceipt) === 'refusal:ap2_cart_hash_mismatch', `UpdateSessionReceipt with wrong cart_hash answered ${caseOf(badReceipt)}`);

      const delivery = new DeliveryAttestationMandate({
        iss: merchantResource.href,
        iat: now,
        jti: `dlv_conf_${run}`,
        order_id: orderId,
        checkout_id: checkoutId,
        cart_hash: cart.cart_hash,
        proof_hash: computeProofHash(`conformance-delivery-${run}`),
      });
      const updated = await rpc.processorSession.updateSessionReceipt({
        checkoutId,
        deliveryAttestationJws: await signJws(merchantKey, delivery),
      });
      expectThat(updated.outcome.case === 'updated', `UpdateSessionReceipt answered ${caseOf(updated)}`);
    }),
  );

  results.push(
    await runCheck('processor.subscription_lifecycle', NEEDS, activeDeclared, async () => {
      const merchantKey = firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-sub-m-${run}`}));
      const walletKey = options.walletKey ?? (await generateLaneKeyPair({kid: `conf-sub-w-${run}`}));
      const checkoutId = `chk_conf_sub_${run}`;
      const lineItems: readonly LineItem[] = [
        {
          id: 'conformance-plan',
          version: 1,
          title: 'Conformance Monthly Plan',
          quantity: 1,
          price: new RecurringPrice({amount_cents: 400, frequency: 'MONTHLY', quote_cents: 400}),
        },
      ];
      const {cart, jws: cartMandateJws} = await signedCartMandate(merchantKey, {
        checkoutId,
        resource: merchantResource,
        processorIssuer,
        maximumTotalCents: 400,
        lineItems,
      });
      const created = await rpc.processorSession.createSession({
        checkoutId,
        cartMandateJws,
        paymentMethods: [paymentMethodRailCodec.toProto('wallet')],
      });
      expectThat(created.outcome.case === 'session', `CreateSession for subscription answered ${caseOf(created)}`);
      const paymentMandateJws = await signedOpenPaymentMandate(walletKey, {
        checkoutId,
        processorIssuer,
        merchantResource,
        cartHash: cart.cart_hash,
        mandateJti: `opm_sub_${run}`,
        budgetCents: 400,
      });
      const accepted = await rpc.wallet.acceptPaymentMandate({checkoutId, paymentMandateJws, idempotencyKey: `acc_sub_${run}`});
      expectThat(accepted.outcome.case === 'accepted', `AcceptPaymentMandate for subscription answered ${caseOf(accepted)}`);

      const badSub = await rpc.processorBilling.recordSubscription({
        checkoutId,
        lineItemId: 'not-a-plan',
        idempotencyKey: `sub_bad_${run}`,
      });
      expectThat(caseOf(badSub) === 'refusal:ap2_charge_invalid', `RecordSubscription for non-recurring line item answered ${caseOf(badSub)}`);

      const recorded = await rpc.processorBilling.recordSubscription({
        checkoutId,
        lineItemId: 'conformance-plan',
        idempotencyKey: `sub_ok_${run}`,
      });
      expectThat(recorded.outcome.case === 'recorded' && recorded.outcome.value.subscription !== undefined, `RecordSubscription answered ${caseOf(recorded)}`);
      if (recorded.outcome.case === 'recorded' && recorded.outcome.value.subscription) {
        const status = subscriptionStatusCodec.fromProto(recorded.outcome.value.subscription.status, 'subscription.status');
        expectThat(status === 'active', `RecordSubscription status was ${status}, expected active`);
      }

      const cancelled = await rpc.processorBilling.cancelSessionSubscription({checkoutId, lineItemId: 'conformance-plan'});
      expectThat(cancelled.outcome.case === 'cancelled', `CancelSessionSubscription answered ${caseOf(cancelled)}`);
    }),
  );

  results.push(
    await runCheck('processor.budget_only_and_reauthorization', NEEDS, activeDeclared, async () => {
      const merchantKey = firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-bud-m-${run}`}));
      const walletKey = options.walletKey ?? (await generateLaneKeyPair({kid: `conf-bud-w-${run}`}));
      const checkoutId = `chk_conf_bud_${run}`;
      const {cart, jws: cartMandateJws} = await signedCartMandate(merchantKey, {
        checkoutId,
        resource: merchantResource,
        processorIssuer,
        lineItems: [],
        maximumTotalCents: 1000,
        predictedBudgetCents: 400,
        description: 'Auction bid authorization',
      });
      const created = await rpc.processorSession.createSession({
        checkoutId,
        cartMandateJws,
        paymentMethods: [paymentMethodRailCodec.toProto('wallet')],
      });
      expectThat(created.outcome.case === 'session', `CreateSession for budget-only checkout answered ${caseOf(created)}`);

      const approval = await rpc.wallet.getApprovalCheckout({checkoutId});
      expectThat(approval.outcome.case === 'checkout', `GetApprovalCheckout for budget-only checkout answered ${caseOf(approval)}`);
      if (approval.outcome.case !== 'checkout') return;
      expectThat(approval.outcome.value.lineItems.length === 0, 'budget-only GetApprovalCheckout should have zero line_items');
      expectThat(approval.outcome.value.predictedBudgetCents === 400n, `expected predicted_budget_cents 400, got ${approval.outcome.value.predictedBudgetCents}`);

      const now = Math.floor(Date.now() / 1000);
      const firstMandateJti = `opm_bud_1_${run}`;
      const firstMandateJws = await signedOpenPaymentMandate(walletKey, {
        checkoutId,
        processorIssuer,
        merchantResource,
        cartHash: cart.cart_hash,
        mandateJti: firstMandateJti,
        budgetCents: 1000,
      });
      const accepted1 = await rpc.wallet.acceptPaymentMandate({
        checkoutId,
        paymentMandateJws: firstMandateJws,
        idempotencyKey: `acc_bud_1_${run}`,
      });
      expectThat(accepted1.outcome.case === 'accepted', `AcceptPaymentMandate for budget-only checkout answered ${caseOf(accepted1)}`);

      const silentUpdate = await rpc.processorSession.updateSessionPricing({
        checkoutId,
        predictedBudgetCents: 800n,
        reason: 'Raise auction bid estimate within live budget',
      });
      expectThat(
        silentUpdate.outcome.case === 'updated' &&
          !silentUpdate.outcome.value.reauthorized &&
          silentUpdate.outcome.value.predictedBudgetCents === 800n &&
          silentUpdate.outcome.value.authorization?.recordedCents === 0n,
        `silent UpdateSessionPricing within live budget answered ${caseOf(silentUpdate)}`,
      );

      const needApproval = await rpc.processorSession.updateSessionPricing({
        checkoutId,
        predictedBudgetCents: 1500n,
        requestedBudgetCents: 2000n,
        reason: 'Raise auction bid limit to $20',
      });
      expectThat(
        needApproval.outcome.case === 'reauthorizationRequired',
        `above-budget UpdateSessionPricing answered ${caseOf(needApproval)}`,
      );
      if (needApproval.outcome.case !== 'reauthorizationRequired') return;
      const reauthId = needApproval.outcome.value.reauthorizationId;
      expectThat(Boolean(reauthId), 'UpdateSessionPricing reauthorization_required must include reauthorization_id');
      expectThat(
        needApproval.outcome.value.predictedBudgetCents === 1500n,
        `expected predicted_budget_cents 1500, got ${String(needApproval.outcome.value.predictedBudgetCents)}`,
      );

      const reauthApproval = await rpc.wallet.getApprovalCheckout({checkoutId});
      expectThat(
        reauthApproval.outcome.case === 'checkout' &&
          reauthApproval.outcome.value.pendingReauthorization?.reauthorizationId === reauthId &&
          reauthApproval.outcome.value.pendingReauthorization?.requestedBudgetCents === 2000n &&
          reauthApproval.outcome.value.pendingReauthorization?.predictedBudgetCents === 1500n,
        'GetApprovalCheckout did not expose pending_reauthorization after UpdateSessionPricing',
      );

      const secondMandateJti = `opm_bud_2_${run}`;
      const secondMandateJws = await signedOpenPaymentMandate(walletKey, {
        checkoutId,
        processorIssuer,
        merchantResource,
        cartHash: cart.cart_hash,
        mandateJti: secondMandateJti,
        budgetCents: 2000,
      });
      const accepted2 = await rpc.wallet.acceptPaymentMandate({
        checkoutId,
        paymentMandateJws: secondMandateJws,
        idempotencyKey: `acc_bud_2_${run}`,
        reauthorizationId: reauthId,
      });
      expectThat(accepted2.outcome.case === 'accepted', `wallet reauthorization AcceptPaymentMandate answered ${caseOf(accepted2)}`);

      const chargeKey = `chg_bud_${run}`;
      const receipt = new ChargeReceipt({
        iss: merchantResource.href,
        jti: `rcp_bud_${run}`,
        iat: now,
        checkout_id: checkoutId,
        payment_mandate_id: secondMandateJti,
        idempotency_key: chargeKey,
        amount_cents: 1500,
        reason: 'Winning auction settlement',
      });
      const charged = await rpc.processorBilling.recordCharge({
        checkoutId,
        idempotencyKey: chargeKey,
        chargeReceiptJws: await signJws(merchantKey, receipt),
      });
      expectThat(charged.outcome.case === 'recorded', `budget-only RecordCharge answered ${caseOf(charged)}`);

      const varCheckoutId = `chk_conf_varadj_${run}`;
      const varCart = await signedCartMandate(merchantKey, {
        checkoutId: varCheckoutId,
        resource: merchantResource,
        processorIssuer,
        maximumTotalCents: 2000,
        predictedBudgetCents: 600,
        lineItems: [
          {id: 'conf-fixed', version: 1, title: 'Base fee', quantity: 1, price: new FixedPrice({amount_cents: 200})},
          {id: 'conf-var', version: 1, title: 'Variable usage', quantity: 1, price: new VariablePrice({billing_terms: 'per unit', quote_cents: 400})},
        ],
      });
      const varCreated = await rpc.processorSession.createSession({
        checkoutId: varCheckoutId,
        cartMandateJws: varCart.jws,
        paymentMethods: [paymentMethodRailCodec.toProto('wallet')],
      });
      expectThat(varCreated.outcome.case === 'session', `CreateSession for variable adjustment answered ${caseOf(varCreated)}`);
      const varMandateJws = await signedOpenPaymentMandate(walletKey, {
        checkoutId: varCheckoutId,
        processorIssuer,
        merchantResource,
        cartHash: varCart.cart.cart_hash,
        mandateJti: `opm_varadj_${run}`,
        budgetCents: 2000,
      });
      const varAccepted = await rpc.wallet.acceptPaymentMandate({
        checkoutId: varCheckoutId,
        paymentMandateJws: varMandateJws,
        idempotencyKey: `acc_varadj_${run}`,
      });
      expectThat(varAccepted.outcome.case === 'accepted', `AcceptPaymentMandate for variable adjustment answered ${caseOf(varAccepted)}`);
      const adjVar = await rpc.processorSession.updateSessionPricing({
        checkoutId: varCheckoutId,
        lineItemPrices: [{lineItemId: 'conf-var', quoteCents: 1100n}],
      });
      expectThat(
        adjVar.outcome.case === 'updated' &&
          !adjVar.outcome.value.reauthorized &&
          adjVar.outcome.value.predictedBudgetCents === 1300n &&
          adjVar.outcome.value.authorization?.recordedCents === 0n,
        `variable line item UpdateSessionPricing answered ${caseOf(adjVar)}`,
      );
      const adjFixed = await rpc.processorSession.updateSessionPricing({
        checkoutId: varCheckoutId,
        lineItemPrices: [{lineItemId: 'conf-fixed', quoteCents: 999n}],
      });
      expectThat(adjFixed.outcome.case === 'refusal', `adjusting a fixed line item must be refused; got ${caseOf(adjFixed)}`);
      await rpc.processorSession.cancelSession({checkoutId: varCheckoutId, reason: 'conformance'});

      const rollup = computeOrderRollup([], [receipt]);
      const orderId = `ord_bud_${run}`;
      const order = new OrderConfirmationMandate({
        iss: merchantResource.href,
        iat: now,
        jti: `ord_bud_${run}`,
        order_id: orderId,
        checkout_id: checkoutId,
        cart_hash: cart.cart_hash,
        payment_mandate_id: secondMandateJti,
        ...rollup,
      });
      const closed = await rpc.processorSession.closeSession({
        checkoutId,
        orderId,
        orderConfirmationJws: await signJws(merchantKey, order),
      });
      expectThat(closed.outcome.case === 'closed', `budget-only CloseSession answered ${caseOf(closed)}`);
    }),
  );

  return results;
}
