import {create} from '@bufbuild/protobuf';
import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BillingService,
  CartSchema,
  CartService,
  CheckoutService,
  CheckoutSessionStatus,
  CheckoutState,
  CloseStatus,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {
  createLanePayments,
  FixedPrice,
  generateLaneKeyPair,
  PaymentNotAdmitted,
  price,
  VariablePrice,
  type CallerIdentity,
  type McpToolResult,
  type OpenPaymentMandate,
} from '../index.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import {instantToProto} from '../lib/proto.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {ChargeReceipt, PaymentReceiptMandate} from '../mandates/receipts.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const RESOURCE = new URL('https://tools.unit.example/mcp');
const ALICE: CallerIdentity = {sub: 'usr_tool_unit', clientResource: 'https://agent.example/mcp'};
type Extra = {caller: CallerIdentity | null};
const extra: Extra = {caller: ALICE};
const parsed = (r: McpToolResult) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

describe('lane.tool', () => {
  it('emits products onto a shared cart with tool attribution and never opens a checkout', async () => {
    const added: Array<{cartId: string; tool?: string; title?: string; amountCents?: bigint}> = [];
    let openCalls = 0;
    const mock = laneMock((on) => {
      on.service(CartService, {
        addCartLine: async (req) => {
          const inline = req.itemRef.case === 'item' ? req.itemRef.value : undefined;
          added.push({
            cartId: req.cartId,
            tool: req.tool,
            title: inline?.title,
            amountCents: req.price?.type.case === 'fixed' ? req.price.type.value.amountCents : undefined,
          });
          return {
            outcome: {
              case: 'cart',
              value: create(CartSchema, {
                cartId: req.cartId,
                currency: 'USD',
                lineItems: [
                  {
                    lineItem: {
                      id: inline?.id ?? 'item_1',
                      version: 1,
                      title: inline?.title ?? 'Flight',
                      quantity: 1,
                      price: req.price,
                    },
                    requiredBuyerFields: [],
                  },
                ],
              }),
            },
          };
        },
      });
      on.service(CheckoutService, {
        openCheckout: async () => {
          openCalls++;
          return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unexpected'}}};
        },
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_tool', clientSecret: 'mcps_test_tool',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const addFlight = lane.tool<{session_id: string; code: string}>(
      {name: 'add_flight', billingSession: (args) => args.session_id},
      async (args, ctx) => {
        const session = await ctx.emitLineItem({
          id: `flight:${args.code}`,
          title: `Flight ${args.code}`,
          price: new FixedPrice({amount_cents: 32000}),
        });
        return {content: [{type: 'text', text: JSON.stringify({due: session.dueNowCents, count: session.lineItems.length})}]};
      },
    );

    const out = await addFlight({session_id: 'trip_1', code: 'UA100'}, extra);
    expect(parsed(out)).toEqual({due: 32000, count: 1});
    expect(added).toEqual([{cartId: 'trip_1', tool: 'add_flight', title: 'Flight UA100', amountCents: 32000n}]);
    expect(openCalls).toBe(0);
  });

  it('routes cartId charges through EmitCharges so an unapproved cart is refused instead of opened', async () => {
    let emitChargeCalls = 0;
    let emitChargesCalls = 0;
    const mock = laneMock((on) => {
      on.service(BillingService, {
        emitCharge: async () => {
          emitChargeCalls++;
          return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'must not call emitCharge for cartId'}}};
        },
        emitCharges: async (req) => {
          emitChargesCalls++;
          expect(req.charges).toHaveLength(1);
          expect(req.charges[0]!.cartId).toBe('trip_unpaid');
          expect(req.charges[0]!.idempotencyKey).toBe('step:1');
          return {
            outcome: {
              case: 'results',
              value: {
                results: [
                  {
                    outcome: {
                      case: 'refusal',
                      value: {code: RefusalCode.AP2_MANDATE_MISSING, message: 'checkout has no approval yet'},
                    },
                  },
                ],
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_tool', clientSecret: 'mcps_test_tool',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const metered = lane.tool<{session_id: string}>(
      {name: 'run_step', billingSession: (args) => args.session_id},
      async (_args, ctx) => {
        await ctx.emitCharge({amountCents: 150, idempotencyKey: 'step:1', lineItemId: 'usage'});
        return {content: [{type: 'text', text: 'never reached'}]};
      },
    );

    const out = await metered({session_id: 'trip_unpaid'}, extra);
    expect(out.isError).toBe(true);
    expect(parsed(out)).toMatchObject({error: 'ap2_mandate_missing'});
    expect(emitChargeCalls).toBe(0);
    expect(emitChargesCalls).toBe(1);
  });

  it('allows handlers to catch PaymentNotAdmitted, rejects invalid charge targets, and closes checkouts', async () => {
    let closedId = '';
    const mock = laneMock((on) => {
      on.service(BillingService, {
        emitCharge: async (req) => ({
          outcome: {
            case: 'refusal',
            value: {code: RefusalCode.AP2_CHECKOUT_CLOSED, message: `closed ${req.checkoutId}`},
          },
        }),
      });
      on.service(CheckoutService, {
        closeCheckout: async (req) => {
          closedId = req.checkoutId;
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: 'sha256:' + 'a'.repeat(64),
                paymentMandateId: 'mnd_1',
                confirmedAt: {seconds: 1700000000n, nanos: 0},
                checkout: {
                  checkoutId: req.checkoutId,
                  cartId: 'trip_1',
                  resource: RESOURCE.href,
                  currency: 'USD',
                  maximumTotalCents: 100n,
                  state: 4,
                  createdAt: {seconds: 1700000000n, nanos: 0},
                  updatedAt: {seconds: 1700000000n, nanos: 0},
                },
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_tool', clientSecret: 'mcps_test_tool',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const checkErrors = lane.tool<{mode: string}>(
      {name: 'check_errors'},
      async (args, ctx) => {
        if (args.mode === 'blank_key') {
          await ctx.emitCharge({amountCents: 100, checkoutId: 'chk_1', idempotencyKey: ' '});
        }
        if (args.mode === 'both_targets') {
          await ctx.emitCharge({amountCents: 100, checkoutId: 'chk_1', sessionId: 'sess_1', idempotencyKey: 'k1'});
        }
        if (args.mode === 'no_session') {
          await ctx.emitLineItem({id: 'x', title: 'X', price: new FixedPrice({amount_cents: 100})});
        }
        if (args.mode === 'catch_not_admitted') {
          try {
            await ctx.emitCharge({amountCents: 100, checkoutId: 'chk_closed', idempotencyKey: 'k2'});
          } catch (err) {
            if (!(err instanceof PaymentNotAdmitted)) throw err;
            return {content: [{type: 'text', text: `caught:${err.status}`}]};
          }
        }
        const closed = await ctx.close({checkoutId: 'chk_finish', orderId: 'ord_finish'});
        return {content: [{type: 'text', text: closed.ok ? closed.checkout.checkoutId : 'err'}]};
      },
    );

    await expect(checkErrors({mode: 'blank_key'}, extra)).rejects.toThrow(TypeError);
    await expect(checkErrors({mode: 'both_targets'}, extra)).rejects.toThrow(TypeError);
    await expect(checkErrors({mode: 'no_session'}, extra)).rejects.toThrow(TypeError);
    expect((await checkErrors({mode: 'catch_not_admitted'}, extra)).content[0]!.text).toBe('caught:refused');
    expect((await checkErrors({mode: 'close'}, extra)).content[0]!.text).toBe('chk_finish');
    expect(closedId).toBe('chk_finish');
  });

  it('resolves shared carts automatically from config.resolveCart, args.cart_id, and MCP sessionId, and reports cartStatus', async () => {
    const seenCarts: string[] = [];
    const mock = laneMock((on) => {
      on.service(CartService, {
        getCart: async (req) => {
          seenCarts.push(req.cartId);
          return {
            outcome: {
              case: 'cart',
              value: create(CartSchema, {
                cartId: req.cartId,
                currency: 'USD',
                ...(req.cartId === 'frozen_cart' ? {checkoutId: 'chk_frozen_1'} : {}),
                lineItems: [],
              }),
            },
          };
        },
      });
      on.service(CheckoutService, {
        getCheckout: async (req) => ({
          outcome: {
            case: 'read',
            value: {
              checkout: {
                checkoutId: req.checkoutId,
                cartId: 'frozen_cart',
                resource: RESOURCE.href,
                currency: 'USD',
                maximumTotalCents: 500n,
                state: 2,
                createdAt: {seconds: 1700000000n, nanos: 0},
                updatedAt: {seconds: 1700000000n, nanos: 0},
              },
            },
          },
        }),
      });
    });

    type SessionExtra = Extra & {sessionId?: string; requestInfo?: {headers?: Record<string, string>}};
    const lane = createLanePayments<SessionExtra>({
      clientId: 'mcpc_auto', clientSecret: 'mcps_test_auto',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const inspect = lane.tool<{session_id?: string}>(
      {name: 'inspect_session'},
      async (_args, ctx) => {
        const st = await ctx.sessionStatus();
        return {content: [{type: 'text', text: JSON.stringify({sessionId: st.sessionId, status: st.status, checkoutId: st.checkout?.checkoutId ?? null})}]};
      },
    );

    expect(parsed(await inspect({session_id: 'from_arg'}, extra))).toEqual({sessionId: 'from_arg', status: 'open', checkoutId: null});
    expect(parsed(await inspect({}, {...extra, sessionId: 'sess_mcp_1'}))).toEqual({sessionId: 'sess_mcp_1', status: 'open', checkoutId: null});
    expect(parsed(await inspect({}, {...extra, requestInfo: {headers: {'Mcp-Session-Id': 'frozen_cart'}}}))).toEqual({
      sessionId: 'frozen_cart',
      status: 'authorized',
      checkoutId: 'chk_frozen_1',
    });

    const laneWithResolver = createLanePayments<SessionExtra>({
      clientId: 'mcpc_auto', clientSecret: 'mcps_test_auto',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
      resolveBillingSession: async (ctx) => (ctx.sessionId ? `custom:${ctx.sessionId}` : null),
    });
    const inspectConfigured = laneWithResolver.tool<Record<string, never>>(
      {name: 'inspect_configured'},
      async (_args, ctx) => {
        const st = await ctx.sessionStatus();
        return {content: [{type: 'text', text: JSON.stringify({sessionId: st.sessionId, status: st.status})}]};
      },
    );
    expect(parsed(await inspectConfigured({}, {...extra, sessionId: 's9'}))).toEqual({sessionId: 'custom:s9', status: 'open'});
    expect(seenCarts).toEqual(['from_arg', 'sess_mcp_1', 'frozen_cart', 'custom:s9']);
  });

  it('supports plain-return wrapping, fixed-price guard on paidTool, and ctx.startBillingSession + ctx.chargeStep on lane.tool', async () => {
    const processor = 'https://pay.getonlane.com/.well-known/lane-processor.json';
    const now = Math.floor(Date.now() / 1000);
    const [merchantKey, walletKey, procKey] = await Promise.all([
      generateLaneKeyPair({kid: 'm_step'}),
      generateLaneKeyPair({kid: 'w_step'}),
      generateLaneKeyPair({kid: 'p_step'}),
    ]);
    const makeAuth = async (checkoutId: string, cartId: string, lineItems: CartMandate['line_items']) => {
      const maximumTotalCents = lineItems.reduce((sum, l) => sum + l.price.quotedCents, 0) || 1000;
      const toolCall = {tool_name: 'run_metered', args_hash: '0'.repeat(64)};
      const cartHash = computeCartHash({
        resource: RESOURCE.href,
        checkoutId,
        sessionOwner: ALICE.sub,
        environment: 'sandbox',
        lineItems,
        maximumTotalCents,
        toolCall,
        acceptedProcessors: [processor],
      });
      const cartMandateJws = await signJws(
        merchantKey,
        new CartMandate({
          iss: RESOURCE.href,
          sub: ALICE.sub,
          aud: processor,
          jti: `cm_${checkoutId}`,
          iat: now,
          exp: now + 900,
          checkout_id: checkoutId,
          cart_hash: cartHash,
          environment: 'sandbox',
          currency: 'USD',
          maximum_total_cents: maximumTotalCents,
          line_items: lineItems,
          tool_call: toolCall,
          accepted_processors: [processor],
        }),
      );
      const pm: OpenPaymentMandate = {
        vct: 'mandate.payment.open.1',
        iss: 'https://wallet.example',
        sub: ALICE.sub,
        aud: processor,
        jti: `pm_${checkoutId}`,
        iat: now,
        exp: now + 3600,
        checkout_id: checkoutId,
        environment: 'sandbox',
        constraints: {
          'payment.budget': {currency: 'USD', max: maximumTotalCents},
          'payment.allowed_payees': {allowed: [RESOURCE.href]},
          'payment.reference': {conditional_transaction_id: cartHash},
        },
      };
      const paymentMandateJws = await signJws(walletKey, {jwtType: 'mandate+sd-jwt', toJwtClaims: () => pm});
      const paymentReceiptJws = await signJws(
        procKey,
        new PaymentReceiptMandate({
          iss: processor,
          aud: RESOURCE.href,
          jti: `pr_${checkoutId}`,
          iat: now,
          exp: now + 3600,
          payment_mandate_id: `pm_${checkoutId}`,
          payment_id: `pay_${checkoutId}`,
          payment_status: {status: 'funds_held'},
          payment_method_details: {environment: 'sandbox', cart_hash: cartHash, checkout_id: checkoutId},
        }),
      );
      return {
        cartHash,
        checkout: {
          checkoutId,
          version: 2,
          state: CheckoutState.AUTHORIZED,
          updatedAt: instantToProto(instantFromUnixSeconds(now), 'updated_at'),
          cartMandateJws,
          cartId,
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
    };

    const varAuth = await makeAuth('chk_var_1', 'sess_var', [
      {id: 'tool:run_metered', version: 1, title: 'run_metered', quantity: 1, price: price.variable('per item', {quoteCents: 1000})},
    ]);
    const fixedAuth = await makeAuth('chk_fix_1', 'sess_fix', [
      {id: 'tool:quick_fix', version: 1, title: 'quick_fix', quantity: 1, price: price.fixed(250)},
    ]);

    const recordedCharges: Array<{checkoutId: string; key: string; amount: bigint}> = [];
    const closedCheckouts: string[] = [];
    const mock = laneMock((on) => {
      on.service(CheckoutService, {
        openCheckout: async (req) => ({
          outcome: {case: 'authorized', value: req.tool === 'quick_fix' ? fixedAuth : varAuth},
        }),
        closeCheckout: async (req) => {
          closedCheckouts.push(req.checkoutId);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: varAuth.cartHash,
                paymentMandateId: `pm_${req.checkoutId}`,
                confirmedAt: instantToProto(instantFromUnixSeconds(now), 'confirmed_at'),
                checkout: {...varAuth.checkout, checkoutId: req.checkoutId, state: CheckoutState.CLOSED},
              },
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          if (req.idempotencyKey === 'chk_var_1:blocked') {
            return {
              outcome: {
                case: 'reauthorizationRequired',
                value: {
                  checkoutId: req.checkoutId,
                  approvalUrl: 'https://pay.getonlane.com/reauth/1',
                  idempotencyKey: req.idempotencyKey,
                  shortfallCents: 500n,
                  supportedPaymentMethods: [],
                },
              },
            };
          }
          const amount = req.amountCents ?? 250n;
          const key = req.idempotencyKey ?? '';
          recordedCharges.push({checkoutId: req.checkoutId, key, amount});
          const receipt = new ChargeReceipt({
            iss: RESOURCE.href,
            jti: `rcp_${recordedCharges.length}`,
            iat: now,
            checkout_id: req.checkoutId,
            payment_mandate_id: `pm_${req.checkoutId}`,
            line_item_id: req.lineItemId,
            amount_cents: Number(amount),
            idempotency_key: key,
          });
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                chargeReceipt: {
                  jti: receipt.jti,
                  checkoutId: req.checkoutId,
                  paymentMandateId: `pm_${req.checkoutId}`,
                  lineItemId: req.lineItemId,
                  amountCents: amount,
                  idempotencyKey: req.idempotencyKey,
                  iat: instantToProto(instantFromUnixSeconds(now), 'iat'),
                  jws: await signJws(merchantKey, receipt),
                },
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_flex', clientSecret: 'mcps_test_flex',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const badFixed = lane.paidTool<Record<string, never>>(
      {name: 'bad_fixed', price: new VariablePrice({billing_terms: 'nope'}) as unknown as FixedPrice},
      () => 'never',
    );
    await expect(badFixed({}, extra)).rejects.toThrow(/only supports fixed prices/);

    const quickFix = lane.paidTool<{label: string}>(
      {name: 'quick_fix', price: 250},
      (args) => ({label: args.label, ignored: undefined}),
    );
    const fixOut = await quickFix({label: 'done'}, extra);
    expect(parsed(fixOut)).toEqual({label: 'done'});
    expect(fixOut.structuredContent).toEqual({label: 'done'});

    let blockedWorkRan = false;
    const metered = lane.tool<{steps: string[]; triggerBlock?: boolean}>(
      {name: 'run_metered'},
      async (args, ctx) => {
        await ctx.startBillingSession({
          price: price.variable('per item', {quoteCents: 1000}),
          autoClose: true,
        });
        if (args.triggerBlock) {
          await ctx.chargeStep('blocked', 500, () => {
            blockedWorkRan = true;
            return 'should not run';
          });
        }
        const results: string[] = [];
        for (const step of args.steps) {
          const {value} = await ctx.chargeStep(
            step,
            (out) => out.costCents,
            () => ({text: `ok:${step}`, costCents: step.length * 10}),
          );
          results.push(value.text);
        }
        return results;
      },
    );

    const blockedRes = await metered({steps: [], triggerBlock: true}, extra);
    expect(blockedWorkRan).toBe(false);
    expect(parsed(blockedRes)).toMatchObject({status: 'reauthorization_required'});

    const okRes = await metered({steps: ['aa', 'bbb']}, extra);
    expect(parsed(okRes)).toEqual(['ok:aa', 'ok:bbb']);
    expect(okRes.structuredContent).toBeUndefined();

    const sess = lane.as(ALICE).billingSession('sess_direct');
    const started = await sess.start({price: price.variable('per item', {quoteCents: 1000})});
    expect(started.paid).toBe(true);
    expect(sess.checkoutId).toBe('chk_var_1');
    const stepDirect = await sess.chargeStep('direct', 75, () => 42);
    expect(stepDirect.value).toBe(42);
    expect(stepDirect.billing.kind).toBe('charge');

    expect(recordedCharges).toEqual([
      {checkoutId: 'chk_fix_1', key: 'chk_fix_1:tool:quick_fix', amount: 250n},
      {checkoutId: 'chk_var_1', key: 'chk_var_1:aa', amount: 20n},
      {checkoutId: 'chk_var_1', key: 'chk_var_1:bbb', amount: 30n},
      {checkoutId: 'chk_var_1', key: 'chk_var_1:direct', amount: 75n},
    ]);
    expect(closedCheckouts).toEqual(['chk_fix_1', 'chk_var_1']);
  });
});
