import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BillingService,
  CheckoutService,
  CheckoutSessionStatus,
  CheckoutState,
  CloseStatus,
  ReversalStatus as ProtoReversalStatus,
  SubscriptionStatus,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {
  FixedPrice,
  RecurringPrice,
  VariablePrice,
  computeProofHash,
  createLanePayments,
  generateLaneKeyPair,
  price,
  type BillingSession,
  type CallerIdentity,
  type OpenPaymentMandate,
} from '../index.js';
import {RecordStatus} from '../definitions.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import {instantToProto} from '../lib/proto.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {ChargeReceipt, DeliveryAttestationMandate, PaymentReceiptMandate} from '../mandates/receipts.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const RESOURCE = new URL('https://shop.handle.example/mcp');
const PROCESSOR = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const CALLER: CallerIdentity = {sub: 'buyer_handle_1', clientResource: 'https://agent.example/client'};
const NOW = Math.floor(Date.now() / 1000);
const PROOF = computeProofHash('delivered-handle');

async function makeAuthorizedFixture(checkoutId: string, lineItems: CartMandate['line_items']) {
  const [merchantKey, walletKey, procKey] = await Promise.all([
    generateLaneKeyPair({kid: `m_${checkoutId}`}),
    generateLaneKeyPair({kid: `w_${checkoutId}`}),
    generateLaneKeyPair({kid: `p_${checkoutId}`}),
  ]);
  const maximumTotalCents = lineItems.reduce((sum, l) => sum + l.price.quotedCents, 0) || 1000;
  const toolCall = {tool_name: 'run_task', args_hash: '0'.repeat(64)};
  const cartHash = computeCartHash({
    resource: RESOURCE.href,
    checkoutId,
    sessionOwner: CALLER.sub,
    environment: 'sandbox',
    lineItems,
    maximumTotalCents,
    toolCall,
    acceptedProcessors: [PROCESSOR],
  });
  const cart = new CartMandate({
    iss: RESOURCE.href,
    sub: CALLER.sub,
    aud: PROCESSOR,
    jti: `cm_${checkoutId}`,
    iat: NOW,
    exp: NOW + 900,
    checkout_id: checkoutId,
    cart_hash: cartHash,
    environment: 'sandbox',
    currency: 'USD',
    maximum_total_cents: maximumTotalCents,
    line_items: lineItems,
    tool_call: toolCall,
    accepted_processors: [PROCESSOR],
  });
  const cartMandateJws = await signJws(merchantKey, cart);
  const paymentMandate: OpenPaymentMandate = {
    vct: 'mandate.payment.open.1',
    iss: 'https://wallet.example',
    sub: CALLER.sub,
    aud: PROCESSOR,
    jti: `pm_${checkoutId}`,
    iat: NOW,
    exp: NOW + 3600,
    checkout_id: checkoutId,
    environment: 'sandbox',
    constraints: {
      'payment.budget': {currency: 'USD', max: maximumTotalCents},
      'payment.allowed_payees': {allowed: [RESOURCE.href]},
      'payment.reference': {conditional_transaction_id: cartHash},
    },
  };
  const paymentMandateJws = await signJws(walletKey, {jwtType: 'mandate+sd-jwt', toJwtClaims: () => paymentMandate});
  const receipt = new PaymentReceiptMandate({
    iss: PROCESSOR,
    aud: RESOURCE.href,
    jti: `pr_${checkoutId}`,
    iat: NOW,
    exp: NOW + 3600,
    payment_mandate_id: `pm_${checkoutId}`,
    payment_id: `pay_${checkoutId}`,
    payment_status: {status: 'funds_held'},
    payment_method_details: {environment: 'sandbox', cart_hash: cartHash, checkout_id: checkoutId},
  });
  const paymentReceiptJws = await signJws(procKey, receipt);
  const delivery = new DeliveryAttestationMandate({
    iss: RESOURCE.href,
    sub: CALLER.sub,
    aud: PROCESSOR,
    jti: `da_${checkoutId}`,
    iat: NOW,
    checkout_id: checkoutId,
    order_id: `ord_${checkoutId}`,
    cart_hash: cartHash,
    proof_hash: PROOF,
  });
  const deliveryAttestationJws = await signJws(merchantKey, delivery);
  return {
    merchantKey,
    cartHash,
    deliveryAttestationJws,
    checkout: {
      checkoutId,
      version: 2,
      state: CheckoutState.AUTHORIZED,
      updatedAt: instantToProto(instantFromUnixSeconds(NOW), 'updated_at'),
      cartMandateJws,
      cartId: `cart_${checkoutId}`,
    },
    session: {
      checkoutId,
      status: CheckoutSessionStatus.AUTHORIZED,
      amountCents: BigInt(maximumTotalCents),
      currency: 'USD',
      chargeCount: 0,
      paymentMandateJws,
      paymentReceiptJws,
      subscriptions: [],
    },
    lineItems: [],
  };
}

describe('CheckoutHandle unification and swappable checkoutId', () => {
  it('validates ids, swaps checkoutId in place, invalidates stale snapshots, and blocks spread copies', async () => {
    const authA = await makeAuthorizedFixture('chk_a', [
      {id: 'plan', version: 1, title: 'Plan', quantity: 1, price: new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'})},
    ]);
    const authB = await makeAuthorizedFixture('chk_b', [
      {id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'metered', quote_cents: 1000})},
    ]);
    const seen: string[] = [];

    const mock = laneMock((on) => {
      on.service(CheckoutService, {
        getCheckout: async (req) => {
          seen.push(`get:${req.checkoutId}`);
          if (req.checkoutId === 'chk_wrong') return {outcome: {case: 'read', value: {}}};
          return {
            outcome: {
              case: 'read',
              value: {checkout: req.checkoutId === 'chk_a' ? authA.checkout : authB.checkout},
            },
          };
        },
        updateCheckoutPricing: async (req) => {
          seen.push(`pricing:${req.checkoutId}`);
          return {
            outcome: {
              case: 'updated',
              value: {
                checkoutId: req.checkoutId,
                paymentMandateId: `pm_${req.checkoutId}`,
                predictedBudgetCents: 1500n,
                reauthorized: false,
                checkout: authB.checkout,
              },
            },
          };
        },
        closeCheckout: async (req) => {
          seen.push(`close:${req.checkoutId}:${req.orderId}`);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: authB.cartHash,
                paymentMandateId: `pm_${req.checkoutId}`,
                confirmedAt: instantToProto(instantFromUnixSeconds(NOW), 'confirmed_at'),
                checkout: {...authB.checkout, state: CheckoutState.CLOSED},
              },
            },
          };
        },
        reverseCheckout: async (req) => {
          seen.push(`reverse:${req.checkoutId}`);
          return {
            outcome: {
              case: 'reversed',
              value: {
                reversalId: 'rev_1',
                checkoutId: req.checkoutId,
                orderId: `ord_${req.checkoutId}`,
                status: ProtoReversalStatus.REFUNDED,
                reversedAmountCents: 200n,
                reversedAt: instantToProto(instantFromUnixSeconds(NOW), 'reversed_at'),
                duplicate: false,
                checkout: {...authB.checkout, state: CheckoutState.CLOSED},
              },
            },
          };
        },
        updateCheckoutReceipt: async (req) => {
          seen.push(`receipt:${req.checkoutId}`);
          return {
            outcome: {
              case: 'delivered',
              value: {
                orderId: `ord_${req.checkoutId}`,
                checkoutId: req.checkoutId,
                cartHash: authB.cartHash,
                deliveredAt: instantToProto(instantFromUnixSeconds(NOW), 'delivered_at'),
                proofHash: req.proofHash,
                deliveryAttestationJws: authB.deliveryAttestationJws,
              },
            },
          };
        },
      });
      on.service(BillingService, {
        cancelSubscription: async (req) => {
          seen.push(`cancelSub:${req.checkoutId}:${req.lineItemId}`);
          return {outcome: {case: 'cancelled', value: {checkoutId: req.checkoutId, lineItemId: req.lineItemId}}};
        },
      });
    });

    const lane = createLanePayments({clientId: 'mcpc_handle', clientSecret: 'mcps_test_handle', resource: RESOURCE, fetchImpl: mock.fetch});
    const buyer = lane.as(CALLER);
    expect(() => buyer.checkout(' ')).toThrow(TypeError);

    const handle = buyer.checkout('chk_wrong');
    expect(handle.checkoutId).toBe('chk_wrong');
    expect(handle.snapshot).toBeNull();
    expect(await handle.get()).toBeNull();

    expect(() => handle.setCheckoutId('')).toThrow(TypeError);
    expect(handle.setCheckoutId('chk_a')).toBe(handle);
    expect(handle.checkoutId).toBe('chk_a');
    const loadedA = await handle.get();
    expect(loadedA?.checkoutId).toBe('chk_a');
    expect(handle.snapshot?.checkoutId).toBe('chk_a');

    expect((await handle.cancelSubscription()).ok).toBe(true);

    handle.setCheckoutId('chk_b');
    expect(handle.checkoutId).toBe('chk_b');
    expect(handle.snapshot).toBeNull();

    const priced = await handle.updatePricing({predictedBudgetCents: 1500});
    expect(priced.status).toBe('updated');
    expect(handle.snapshot?.checkoutId).toBe('chk_b');

    const closed = await handle.close();
    expect(closed.ok).toBe(true);
    expect((await handle.reverse({amountCents: 200})).ok).toBe(true);
    const attested = await handle.updateReceipt({proofHash: PROOF});
    expect(attested.payload.checkout_id).toBe('chk_b');

    await expect(handle.get.call({...handle} as BillingSession)).rejects.toThrow(TypeError);

    expect(seen).toEqual([
      'get:chk_wrong',
      'get:chk_a',
      'cancelSub:chk_a:plan',
      'pricing:chk_b',
      'close:chk_b:ord_chk_b',
      'reverse:chk_b',
      'receipt:chk_b',
    ]);
  });

  it('sets a CheckoutHandle from client code in lane.tool and swaps checkoutId when incorrect', async () => {
    const authCorrect = await makeAuthorizedFixture('chk_correct', [
      {id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'metered', quote_cents: 1000})},
    ]);
    const chargeReceipt = new ChargeReceipt({
      iss: RESOURCE.href,
      jti: 'rcp_ok_1',
      iat: NOW,
      checkout_id: 'chk_correct',
      payment_mandate_id: 'pm_chk_correct',
      line_item_id: 'usage',
      amount_cents: 150,
      idempotency_key: 'step:1',
    });
    const chargeJws = await signJws(authCorrect.merchantKey, chargeReceipt);

    const seen: string[] = [];
    const mock = laneMock((on) => {
      on.service(CheckoutService, {
        getCheckout: async (req) => {
          seen.push(`get:${req.checkoutId}`);
          if (req.checkoutId !== 'chk_correct') return {outcome: {case: 'read', value: {}}};
          return {outcome: {case: 'read', value: {checkout: authCorrect.checkout}}};
        },
        closeCheckout: async (req) => {
          seen.push(`close:${req.checkoutId}:${req.orderId}`);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: authCorrect.cartHash,
                paymentMandateId: 'pm_chk_correct',
                confirmedAt: instantToProto(instantFromUnixSeconds(NOW), 'confirmed_at'),
                checkout: {...authCorrect.checkout, state: CheckoutState.CLOSED},
              },
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          seen.push(`charge:${req.checkoutId}`);
          if (req.checkoutId !== 'chk_correct') {
            return {
              outcome: {
                case: 'refusal',
                value: {code: RefusalCode.AP2_MANDATE_MISSING, message: 'unknown checkout'},
              },
            };
          }
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                chargeReceipt: {
                  jti: chargeReceipt.jti,
                  checkoutId: req.checkoutId,
                  paymentMandateId: 'pm_chk_correct',
                  lineItemId: req.lineItemId,
                  amountCents: 150n,
                  idempotencyKey: req.idempotencyKey,
                  iat: instantToProto(instantFromUnixSeconds(NOW), 'iat'),
                  jws: chargeJws,
                },
              },
            },
          };
        },
      });
    });

    type Extra = {caller: CallerIdentity; sessionHandle?: BillingSession};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_tool_handle', clientSecret: 'mcps_test_tool_handle',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
      resolveBillingSession: (ctx) => ctx.sessionHandle,
    });

    const clientHandle = lane.as(CALLER).checkout('chk_wrong');
    const billAndClose = lane.tool<{fallback_id: string}>(
      {name: 'bill_and_close', billingSession: (_args, extra) => extra.sessionHandle},
      async (args, ctx) => {
        expect(ctx.session).toBe(clientHandle);
        expect(ctx.checkoutId).toBe('chk_wrong');
        if (!(await ctx.getCheckout())) {
          ctx.setCheckoutId(args.fallback_id);
        }
        expect(clientHandle.checkoutId).toBe('chk_correct');
        const billed = await ctx.emitCharge({amountCents: 150, lineItemId: 'usage', idempotencyKey: 'step:1'});
        const closed = await ctx.close();
        return {
          checkoutId: ctx.checkoutId,
          kind: billed.kind,
          closed: closed.ok,
        };
      },
    );

    const out = await billAndClose({fallback_id: 'chk_correct'}, {caller: CALLER, sessionHandle: clientHandle});
    expect(JSON.parse(out.content[0]!.text)).toEqual({
      checkoutId: 'chk_correct',
      kind: 'charge',
      closed: true,
    });
    expect(clientHandle.checkoutId).toBe('chk_correct');
    expect(seen).toEqual(['get:chk_wrong', 'charge:chk_correct', 'close:chk_correct:ord_chk_correct']);
  });

  it('binds a client-provided BillingSession in lane.tool and lane.paidTool and redirects billing, auto-close, and auto-cancel after setCheckoutId', async () => {
    const authOpened = await makeAuthorizedFixture('chk_initial', [
      {id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'metered', quote_cents: 1000})},
    ]);
    const authSwapped = await makeAuthorizedFixture('chk_swapped', [
      {id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'metered', quote_cents: 1000})},
    ]);
    const authFixed = await makeAuthorizedFixture('chk_fixed_initial', [
      {id: 'tool:run_fixed', version: 1, title: 'run_fixed', quantity: 1, price: price.fixed(500)},
    ]);
    const authFixedSwapped = await makeAuthorizedFixture('chk_fixed_swapped', [
      {id: 'tool:run_fixed', version: 1, title: 'run_fixed', quantity: 1, price: price.fixed(500)},
    ]);
    const chargeReceipt = new ChargeReceipt({
      iss: RESOURCE.href,
      jti: 'rcp_swap_1',
      iat: NOW,
      checkout_id: 'chk_swapped',
      payment_mandate_id: 'pm_chk_swapped',
      line_item_id: 'usage',
      amount_cents: 250,
      idempotency_key: 'swap-1',
    });
    const chargeJws = await signJws(authSwapped.merchantKey, chargeReceipt);

    const seen: string[] = [];
    const mock = laneMock((on) => {
      on.service(CheckoutService, {
        openCheckout: async (req) => ({
          outcome: {
            case: 'authorized',
            value: req.tool === 'run_task' ? authOpened : authFixed,
          },
        }),
        getCheckout: async (req) => ({
          outcome: {
            case: 'read',
            value: {
              checkout: req.checkoutId === 'chk_fixed_swapped' ? authFixedSwapped.checkout : authSwapped.checkout,
            },
          },
        }),
        closeCheckout: async (req) => {
          seen.push(`close:${req.checkoutId}:${req.orderId}`);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: authSwapped.cartHash,
                paymentMandateId: `pm_${req.checkoutId}`,
                confirmedAt: instantToProto(instantFromUnixSeconds(NOW), 'confirmed_at'),
                checkout: {...authSwapped.checkout, checkoutId: req.checkoutId, state: CheckoutState.CLOSED},
              },
            },
          };
        },
        cancelCheckout: async (req) => {
          seen.push(`cancel:${req.checkoutId}`);
          return {
            outcome: {
              case: 'cancelled',
              value: {
                checkoutId: req.checkoutId,
                checkout: {...authSwapped.checkout, checkoutId: req.checkoutId, state: CheckoutState.CANCELLED},
              },
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          seen.push(`charge:${req.checkoutId}`);
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                chargeReceipt: {
                  jti: chargeReceipt.jti,
                  checkoutId: req.checkoutId,
                  paymentMandateId: `pm_${req.checkoutId}`,
                  lineItemId: req.lineItemId,
                  amountCents: req.amountCents ?? 500n,
                  idempotencyKey: req.idempotencyKey,
                  iat: instantToProto(instantFromUnixSeconds(NOW), 'iat'),
                  jws: chargeJws,
                },
              },
            },
          };
        },
      });
    });

    type Extra = {caller: CallerIdentity; handle: BillingSession};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid_handle', clientSecret: 'mcps_test_paid_handle',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const externalHandle = lane.as(CALLER).checkout('chk_placeholder');
    const runSuccess = lane.tool<{swap_to: string}>(
      {
        name: 'run_task',
        billingSession: (_args, extra) => extra.handle,
      },
      async (args, ctx) => {
        const paid = await ctx.startBillingSession({
          price: price.variable('metered', {quoteCents: 1000}),
          autoClose: true,
        });
        expect(ctx.session).toBe(externalHandle);
        expect(externalHandle.checkoutId).toBe('chk_initial');
        expect(paid.checkoutId).toBe('chk_initial');
        ctx.setCheckoutId(args.swap_to);
        expect(externalHandle.checkoutId).toBe('chk_swapped');
        expect(ctx.checkoutId).toBe('chk_swapped');
        await ctx.emitCharge({amountCents: 250, lineItemId: 'usage', idempotencyKey: 'swap-1'});
        return `billed:${ctx.checkoutId}`;
      },
    );

    const out = await runSuccess({swap_to: 'chk_swapped'}, {caller: CALLER, handle: externalHandle});
    expect(out.content[0]!.text).toBe('billed:chk_swapped');
    expect(externalHandle.checkoutId).toBe('chk_swapped');

    const fixedHandle = lane.as(CALLER).checkout('chk_fixed_placeholder');
    const runFixed = lane.paidTool<Record<string, never>>(
      {
        name: 'run_fixed',
        price: 500,
        billingSession: (_args, extra) => extra.handle,
      },
      async (_args, paid) => {
        expect(paid.session).toBe(fixedHandle);
        paid.setCheckoutId('chk_fixed_swapped');
        return `fixed:${paid.checkoutId}`;
      },
    );
    const fixedOut = await runFixed({}, {caller: CALLER, handle: fixedHandle});
    expect(fixedOut.content[0]!.text).toBe('fixed:chk_fixed_swapped');
    expect(fixedHandle.checkoutId).toBe('chk_fixed_swapped');

    const failHandle = lane.as(CALLER).checkout('chk_placeholder_2');
    const runFail = lane.paidTool<Record<string, never>>(
      {
        name: 'run_fail',
        price: 500,
        billingSession: (_args, extra) => extra.handle,
      },
      async (_args, paid) => {
        paid.setCheckoutId('chk_cancel_target');
        throw new Error('upstream failure');
      },
    );
    await expect(runFail({}, {caller: CALLER, handle: failHandle})).rejects.toThrow('upstream failure');

    expect(seen).toEqual([
      'charge:chk_swapped',
      'close:chk_swapped:ord_chk_swapped',
      'charge:chk_fixed_swapped',
      'close:chk_fixed_swapped:ord_chk_fixed_swapped',
      'cancel:chk_cancel_target',
    ]);
  });
});
