import {create} from '@bufbuild/protobuf';
import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BillingService,
  QuoteSchema,
  QuoteService,
  CheckoutService,
  CheckoutState,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {CheckoutSessionStatus, SubscriptionStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {createLanePayments, type CallerIdentity} from '../index.js';
import {FixedPrice, RecurringPrice} from '../line-items/prices.js';
import {generateLaneKeyPair} from '../signing.js';
import {type OpenPaymentMandate} from '../ap2.js';
import {RecordStatus} from '../definitions.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {ChargeReceipt, PaymentReceiptMandate} from '../mandates/receipts.js';
import {signJws} from '../mandates/mandate.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import {instantToProto} from '../lib/proto.js';
import {frozenAnswer, laneMock} from '../../fixtures/lane-mock.fixture.js';
import {failureOf} from '../../fixtures/not-admitted.fixture.js';

const RESOURCE = new URL('https://shop.sub.example/mcp');
const PROCESSOR = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const CALLER: CallerIdentity = {sub: 'buyer_sub_1', clientResource: 'https://agent.example/client'};
const NOW = Math.floor(Date.now() / 1000);
const PAID_THROUGH = instantFromUnixSeconds(NOW + 30 * 86_400);

async function makeAuthorizedCheckout(lineItems: CartMandate['line_items'], checkoutId = 'chk_sub_1') {
  const [merchantKey, walletKey, procKey] = await Promise.all([
    generateLaneKeyPair({kid: 'm1'}),
    generateLaneKeyPair({kid: 'w1'}),
    generateLaneKeyPair({kid: 'p1'}),
  ]);
  const maximumTotalCents = lineItems.reduce((sum, l) => sum + l.price.expectedCents, 0);
  const toolCall = {tool_name: 'start_plan', args_hash: '0'.repeat(64)};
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
  return {
    merchantKey,
    checkout: {
      checkoutId,
      version: 2,
      state: CheckoutState.AUTHORIZED,
      updatedAt: instantToProto(instantFromUnixSeconds(NOW), 'updated_at'),
      cartMandateJws,
      quoteId: `cart_${checkoutId}`,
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

describe('unified emitCharge subscription derivation and cancelSubscription', () => {
  it('omits separate emitSubscription and subscription() methods on clients and exposes emitCharge + cancelSubscription', () => {
    const lane = createLanePayments({clientId: 'mcpc_sub', clientSecret: 'mcps_test_sub', resource: RESOURCE});
    const buyer = lane.as(CALLER);
    const merchant = lane.asMerchant();
    expect('emitSubscription' in buyer).toBe(false);
    expect('subscription' in buyer).toBe(false);
    expect('emitSubscription' in merchant).toBe(false);
    expect('subscription' in merchant).toBe(false);
    expect(typeof buyer.emitCharge).toBe('function');
    expect(typeof buyer.cancelSubscription).toBe('function');
    expect(typeof merchant.emitCharge).toBe('function');
    expect(typeof merchant.cancelSubscription).toBe('function');
  });

  it('derives EmitSubscription on cold emitCharge when processor refuses a recurring line, and cancels via cancelSubscription', async () => {
    const seen: {charge: unknown[]; sub: unknown[]; cancel: unknown[]} = {charge: [], sub: [], cancel: []};
    const mock = laneMock((on) => {
      on.service(BillingService, {
        emitCharge: async (req) => {
          seen.charge.push({checkoutId: req.checkoutId, lineItemId: req.lineItemId, amountCents: req.amountCents});
          if (req.lineItemId === 'plan') {
            return {
              outcome: {
                case: 'refusal',
                value: {
                  code: RefusalCode.CHARGE_INVALID,
                  message: 'line item "plan" is recurring; its periods bill through its subscription',
                },
              },
            };
          }
          return {
            outcome: {
              case: 'refusal',
              value: {code: RefusalCode.CHARGE_INVALID, message: 'variable line requires amountCents'},
            },
          };
        },
        emitSubscription: async (req) => {
          seen.sub.push({
            checkoutId: req.checkoutId,
            lineItemId: req.lineItemId,
            idempotencyKey: req.idempotencyKey,
            actor: req.actor?.type.case,
          });
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                subscription: {
                  lineItemId: req.lineItemId,
                  status: SubscriptionStatus.ACTIVE,
                  paidThrough: instantToProto(PAID_THROUGH, 'paid_through'),
                },
                authorization: {
                  budgetCents: 10_800n,
                  recordedCents: 900n,
                  remainingCents: 9_900n,
                  capturedCents: 900n,
                  expiresAt: instantToProto(PAID_THROUGH, 'expires_at'),
                },
              },
            },
          };
        },
        cancelSubscription: async (req) => {
          seen.cancel.push({checkoutId: req.checkoutId, lineItemId: req.lineItemId, actor: req.actor?.type.case});
          return {
            outcome: {
              case: 'cancelled',
              value: {checkoutId: req.checkoutId, lineItemId: req.lineItemId},
            },
          };
        },
      });
    });

    const lane = createLanePayments({clientId: 'mcpc_sub', clientSecret: 'mcps_test_sub', resource: RESOURCE, fetchImpl: mock.fetch});
    const started = await lane.as(CALLER).emitCharge({checkoutId: 'chk_1', lineItemId: 'plan', idempotencyKey: 'plan-1'});
    expect(started.status).toBe(RecordStatus.Recorded);
    if (started.status !== RecordStatus.Recorded || started.kind !== 'subscription') {
      throw new Error('expected recorded subscription');
    }
    expect(started.subscription).toEqual({line_item_id: 'plan', status: 'active', paid_through: PAID_THROUGH});
    expect(started.authorization?.remainingCents).toBe(9_900);
    expect(JSON.parse(started.withToolOutput().content[0]!.text)).toEqual({
      status: 'subscription_recorded',
      checkout_id: 'chk_1',
      line_item_id: 'plan',
      paid_through: PAID_THROUGH,
    });

    const explicitAmountRefused = await failureOf(lane.as(CALLER).emitCharge({
      checkoutId: 'chk_1',
      lineItemId: 'plan',
      amountCents: 500,
    }));
    expect(explicitAmountRefused).toMatchObject({status: 'refused', errorCode: 'charge_invalid'});
    expect(seen.sub).toHaveLength(1);

    const cancelled = await lane.asMerchant().cancelSubscription({checkoutId: 'chk_1', lineItemId: 'plan'});
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) throw new Error('expected ok');
    expect(JSON.parse(cancelled.result.content[0]!.text)).toEqual({
      status: 'subscription_cancelled',
      checkout_id: 'chk_1',
      line_item_id: 'plan',
    });

    expect(seen.sub).toEqual([{checkoutId: 'chk_1', lineItemId: 'plan', idempotencyKey: 'plan-1', actor: 'caller'}]);
    expect(seen.cancel).toEqual([{checkoutId: 'chk_1', lineItemId: 'plan', actor: 'merchant'}]);
  });

  it('routes recurring lines via EmitSubscription in 1 RPC on PaidCheckout, CheckoutHandle, and lane.paidTool, and caches cold handles', async () => {
    const singlePlanLines: CartMandate['line_items'] = [
      {id: 'pro', version: 1, title: 'Pro monthly', quantity: 1, price: new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'})},
    ];
    const mixedLines: CartMandate['line_items'] = [
      {id: 'setup', version: 1, title: 'Setup', quantity: 1, price: new FixedPrice({amount_cents: 500})},
      {id: 'pro', version: 1, title: 'Pro monthly', quantity: 1, price: new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'})},
    ];
    const singleAuth = await makeAuthorizedCheckout(singlePlanLines, 'chk_single');
    const mixedAuth = await makeAuthorizedCheckout(mixedLines, 'chk_mixed');

    const chargeReceipt = new ChargeReceipt({
      iss: RESOURCE.href,
      jti: 'rcp_setup_1',
      iat: NOW,
      checkout_id: 'chk_mixed',
      payment_mandate_id: 'pm_chk_mixed',
      line_item_id: 'setup',
      amount_cents: 500,
      idempotency_key: 'setup-1',
    });
    const chargeReceiptJws = await signJws(mixedAuth.merchantKey, chargeReceipt);

    const calls: string[] = [];
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, req.quoteId === 'mixed' ? 'chk_mixed' : 'chk_single'),
      });
      on.service(CheckoutService, {
        openCheckout: async (req) => ({
          outcome: {case: 'authorized', value: req.checkoutId === 'chk_mixed' ? mixedAuth : singleAuth},
        }),
        getCheckout: async (req) => {
          calls.push(`getCheckout:${req.checkoutId}`);
          return {
            outcome: {
              case: 'read',
              value: {checkout: req.checkoutId === 'chk_mixed' ? mixedAuth.checkout : singleAuth.checkout},
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          calls.push(`emitCharge:${req.checkoutId}:${req.lineItemId ?? ''}`);
          if (req.lineItemId === 'setup') {
            return {
              outcome: {
                case: 'recorded',
                value: {
                  duplicate: false,
                  chargeReceipt: {
                    jti: chargeReceipt.jti,
                    checkoutId: 'chk_mixed',
                    paymentMandateId: 'pm_chk_mixed',
                    lineItemId: 'setup',
                    amountCents: 500n,
                    idempotencyKey: req.idempotencyKey,
                    iat: instantToProto(instantFromUnixSeconds(NOW), 'iat'),
                    jws: chargeReceiptJws,
                  },
                },
              },
            };
          }
          return {
            outcome: {case: 'refusal', value: {code: RefusalCode.CHARGE_INVALID, message: 'invalid charge'}},
          };
        },
        emitSubscription: async (req) => {
          calls.push(`emitSubscription:${req.checkoutId}:${req.lineItemId}`);
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                subscription: {lineItemId: req.lineItemId, status: SubscriptionStatus.ACTIVE},
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<{caller: CallerIdentity}>({
      clientId: 'mcpc_sub', clientSecret: 'mcps_test_sub',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const single = lane.as(CALLER).quote('single');
    await single.freeze({
      tool: 'start_plan',
      args: {},
      lineItems: [{id: 'pro', title: 'Pro monthly', price: new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'})}],
    });
    const paid = await single.checkout();
    if (!paid.paid) throw new Error('expected paid');
    const started = await paid.emitCharge({idempotencyKey: 'sub-1'});
    expect(started).toMatchObject({status: RecordStatus.Recorded, kind: 'subscription'});

    const mixed = lane.as(CALLER).quote('mixed');
    await mixed.freeze({
      tool: 'start_plan',
      args: {},
      lineItems: [
        {id: 'setup', title: 'Setup', price: new FixedPrice({amount_cents: 500})},
        {id: 'pro', title: 'Pro monthly', price: new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'})},
      ],
    });
    const mixedPaid = await mixed.checkout();
    if (!mixedPaid.paid) throw new Error('expected paid');
    const fixedRes = await mixedPaid.emitCharge({lineItemId: 'setup', idempotencyKey: 'setup-1'});
    expect(fixedRes).toMatchObject({status: RecordStatus.Recorded, kind: 'charge'});
    const subRes = await mixedPaid.emitCharge({lineItemId: 'pro', idempotencyKey: 'sub-2'});
    expect(subRes).toMatchObject({status: RecordStatus.Recorded, kind: 'subscription'});

    const startPlanTool = lane.tool(
      {name: 'start_plan'},
      async (_args, ctx) => {
        const q = ctx.quote('plan_q');
        await q.freeze({
          lineItems: [{id: 'pro', title: 'Pro monthly', price: new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY'})}],
        });
        await q.checkout();
        const res = await ctx.emitCharge({idempotencyKey: 'tool-sub-1'});
        expect(res).toMatchObject({status: RecordStatus.Recorded, kind: 'subscription'});
        return 'subscribed';
      },
    );
    const out = await startPlanTool({}, {caller: CALLER});
    expect(out.content[0]!.text).toBe('subscribed');

    const coldHandle = lane.as(CALLER).quote({checkoutId: 'chk_single'});
    expect(coldHandle.snapshot).toBeNull();
    const firstCold = await coldHandle.emitCharge({idempotencyKey: 'cold-1'});
    expect(firstCold).toMatchObject({status: RecordStatus.Recorded, kind: 'subscription'});
    expect(coldHandle.snapshot?.checkoutId).toBe('chk_single');
    const secondWarm = await coldHandle.emitCharge({idempotencyKey: 'cold-2'});
    expect(secondWarm).toMatchObject({status: RecordStatus.Recorded, kind: 'subscription'});

    expect(calls).toEqual([
      'emitSubscription:chk_single:pro',
      'emitCharge:chk_mixed:setup',
      'emitSubscription:chk_mixed:pro',
      'emitSubscription:chk_single:pro',
      'emitCharge:chk_single:',
      'getCheckout:chk_single',
      'emitSubscription:chk_single:pro',
      'emitSubscription:chk_single:pro',
    ]);
  });

  it('derives EmitSubscription on quoteId charges, emitCharges batches, reauthorization, and unauthenticated callers', async () => {
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        getQuote: async (req) => ({
          outcome: {
            case: 'quote',
            value: create(QuoteSchema, {
              quoteId: req.quoteId,
              currency: 'USD',
              checkoutId: 'chk_cart_sub',
              lineItems: [
                {
                  lineItem: {
                    id: 'plan',
                    version: 1,
                    title: 'Pro',
                    quantity: 1,
                    price: {type: {case: 'recurring', value: {amountCents: 900n, frequency: 2}}},
                  },
                  requiredBuyerFields: [],
                },
              ],
            }),
          },
        }),
      });
      on.service(BillingService, {
        emitCharge: async (req) => ({
          outcome: {
            case: 'refusal',
            value: {
              code: RefusalCode.CHARGE_INVALID,
              message: `line item "${req.lineItemId}" is recurring`,
            },
          },
        }),
        emitCharges: async (req) => ({
          outcome: {
            case: 'results',
            value: {
              results: req.charges.map((c) => ({
                outcome: {
                  case: 'refusal' as const,
                  value: {
                    code: RefusalCode.CHARGE_INVALID,
                    message: `line item "${c.lineItemId}" is recurring`,
                  },
                },
              })),
            },
          },
        }),
        emitSubscription: async (req) => {
          if (req.lineItemId === 'over_budget') {
            return {
              outcome: {
                case: 'reauthorizationRequired',
                value: {
                  checkoutId: req.checkoutId,
                  idempotencyKey: req.idempotencyKey ?? 'sub_k',
                  approvalUrl: 'https://checkout.getonlane.com/reauth/1',
                  requestedBudgetCents: 5000n,
                  supportedPaymentMethods: [],
                },
              },
            };
          }
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                subscription: {lineItemId: req.lineItemId, status: SubscriptionStatus.ACTIVE},
              },
            },
          };
        },
        cancelSubscription: async () => ({
          outcome: {case: 'refusal', value: {code: RefusalCode.CHECKOUT_CLOSED, message: 'already cancelled'}},
        }),
      });
    });

    const lane = createLanePayments({clientId: 'mcpc_sub', clientSecret: 'mcps_test_sub', resource: RESOURCE, fetchImpl: mock.fetch});
    const buyer = lane.as(CALLER);

    const [fromSession] = await buyer.emitCharges([{quoteId: 'sess_sub_1', lineItemId: 'plan', idempotencyKey: 'sub-cart'}]);
    expect(fromSession).toMatchObject({status: RecordStatus.Recorded, kind: 'subscription'});

    const fromBatch = await buyer.emitCharges([{checkoutId: 'chk_1', lineItemId: 'plan', idempotencyKey: 'sub-batch'}]);
    expect(fromBatch[0]).toMatchObject({status: RecordStatus.Recorded, kind: 'subscription'});

    const reauth = await failureOf(buyer.emitCharge({checkoutId: 'chk_1', lineItemId: 'over_budget', idempotencyKey: 'k_over'}));
    expect(reauth).toMatchObject({
      status: RecordStatus.ReauthorizationRequired,
      checkoutId: 'chk_1',
      requestedBudgetCents: 5000,
    });

    const unauth = lane.as(null);
    expect(await failureOf(unauth.emitCharge({checkoutId: 'chk_1', lineItemId: 'plan'}))).toMatchObject({
      status: 'refused',
      errorCode: 'caller_unauthenticated',
    });
    expect(await unauth.cancelSubscription({checkoutId: 'chk_1', lineItemId: 'plan'})).toMatchObject({
      ok: false,
      errorCode: 'caller_unauthenticated',
    });
  });
});
