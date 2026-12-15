import {create} from '@bufbuild/protobuf';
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
  FixedPrice,
  VariablePrice,
  createLanePayments,
  generateLaneKeyPair,
  type BillingSession,
  type CallerIdentity,
  type OpenPaymentMandate,
} from '../index.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import {instantToProto} from '../lib/proto.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {ChargeReceipt, PaymentReceiptMandate} from '../mandates/receipts.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const RESOURCE = new URL('https://shop.session.example/mcp');
const PROCESSOR = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const CALLER: CallerIdentity = {sub: 'buyer_session_1', clientResource: 'https://agent.example/client'};
const NOW = Math.floor(Date.now() / 1000);

async function makeAuthorizedCheckout(checkoutId: string, sessionId: string, lineItems: CartMandate['line_items']) {
  const [merchantKey, walletKey, procKey] = await Promise.all([
    generateLaneKeyPair({kid: `m_${checkoutId}`}),
    generateLaneKeyPair({kid: `w_${checkoutId}`}),
    generateLaneKeyPair({kid: `p_${checkoutId}`}),
  ]);
  const maximumTotalCents = lineItems.reduce((sum, l) => sum + l.price.quotedCents, 0) || 1000;
  const toolCall = {tool_name: 'run_session', args_hash: '0'.repeat(64)};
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
    cartHash,
    checkout: {
      checkoutId,
      version: 2,
      state: CheckoutState.AUTHORIZED,
      updatedAt: instantToProto(instantFromUnixSeconds(NOW), 'updated_at'),
      cartMandateJws,
      cartId: sessionId,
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

describe('stateless billing sessions and single paid-tool capture', () => {
  it('captures a billing session in a single paidTool, resolves frozen checkouts on close, and keeps single-tool-call paidTools isolated', async () => {
    const authSession = await makeAuthorizedCheckout('chk_sess_1', 'research:sess_1', [
      {id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'metered', quote_cents: 1000})},
    ]);
    const authSingle = await makeAuthorizedCheckout('chk_single_1', 'quick_quote:hash', [
      {id: 'tool:quick_quote', version: 1, title: 'quick_quote', quantity: 1, price: new FixedPrice({amount_cents: 100})},
    ]);
    const singleReceipt = new ChargeReceipt({
      iss: RESOURCE.href,
      jti: 'rcp_single_1',
      iat: NOW,
      checkout_id: 'chk_single_1',
      payment_mandate_id: 'pm_chk_single_1',
      line_item_id: 'tool:quick_quote',
      amount_cents: 100,
      idempotency_key: 'chk_single_1:tool:quick_quote',
    });
    const singleReceiptJws = await signJws(authSingle.merchantKey, singleReceipt);
    const sessionReceipt = new ChargeReceipt({
      iss: RESOURCE.href,
      jti: 'rcp_sess_1',
      iat: NOW,
      checkout_id: 'chk_sess_1',
      payment_mandate_id: 'pm_chk_sess_1',
      line_item_id: 'usage',
      amount_cents: 150,
      idempotency_key: 'sess_1:q1',
    });
    const sessionReceiptJws = await signJws(authSession.merchantKey, sessionReceipt);

    const openedSessions: Array<{sessionId: string; reopenClosedCart?: boolean}> = [];
    const closedIds: string[] = [];
    const frozenBySession = new Map<string, string>();

    const mock = laneMock((on) => {
      on.service(CartService, {
        getCart: async (req) => ({
          outcome: {
            case: 'cart',
            value: create(CartSchema, {
              cartId: req.cartId,
              currency: 'USD',
              ...(frozenBySession.has(req.cartId) ? {checkoutId: frozenBySession.get(req.cartId)!} : {}),
              lineItems: [],
            }),
          },
        }),
      });
      on.service(CheckoutService, {
        openCheckout: async (req) => {
          openedSessions.push({sessionId: req.cartId, reopenClosedCart: req.reopenClosedCart});
          if (req.cartId.startsWith('research:')) {
            frozenBySession.set(req.cartId, 'chk_sess_1');
            return {outcome: {case: 'authorized', value: authSession}};
          }
          return {outcome: {case: 'authorized', value: authSingle}};
        },
        closeCheckout: async (req) => {
          closedIds.push(req.checkoutId);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: req.checkoutId === 'chk_sess_1' ? authSession.cartHash : authSingle.cartHash,
                paymentMandateId: `pm_${req.checkoutId}`,
                confirmedAt: instantToProto(instantFromUnixSeconds(NOW), 'confirmed_at'),
                checkout: {
                  ...(req.checkoutId === 'chk_sess_1' ? authSession.checkout : authSingle.checkout),
                  state: CheckoutState.CLOSED,
                },
              },
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => ({
          outcome: {
            case: 'recorded',
            value: {
              duplicate: false,
              chargeReceipt: {
                jti: singleReceipt.jti,
                checkoutId: req.checkoutId,
                paymentMandateId: 'pm_chk_single_1',
                lineItemId: req.lineItemId,
                amountCents: 100n,
                idempotencyKey: req.idempotencyKey,
                iat: instantToProto(instantFromUnixSeconds(NOW), 'iat'),
                jws: singleReceiptJws,
              },
            },
          },
        }),
        emitCharges: async (req) => ({
          outcome: {
            case: 'results',
            value: {
              results: req.charges.map((c) => ({
                outcome: {
                  case: 'recorded' as const,
                  value: {
                    duplicate: false,
                    chargeReceipt: {
                      jti: sessionReceipt.jti,
                      checkoutId: 'chk_sess_1',
                      paymentMandateId: 'pm_chk_sess_1',
                      lineItemId: c.lineItemId ?? 'usage',
                      amountCents: 150n,
                      idempotencyKey: c.idempotencyKey,
                      iat: instantToProto(instantFromUnixSeconds(NOW), 'iat'),
                      jws: sessionReceiptJws,
                    },
                  },
                },
              })),
            },
          },
        }),
      });
    });

    type Extra = {caller: CallerIdentity; threadId?: string};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_session', clientSecret: 'mcps_test_session',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
      resolveBillingSession: (_ctx, args) => {
        const id = (args as {session_id?: string} | undefined)?.session_id;
        return id ? `research:${id}` : null;
      },
    });

    const quickQuote = lane.paidTool<{symbol: string}>(
      {name: 'quick_quote', price: new FixedPrice({amount_cents: 100})},
      async (args, paid) => ({
        content: [{type: 'text', text: `${args.symbol}:${paid.sessionId}`}],
      }),
    );

    const startResearch = lane.tool<{session_id: string; budget_cents: number}>(
      {
        name: 'start_research',
        billingSession: (args) => `research:${args.session_id}`,
      },
      async (args, ctx) => {
        const paid = await ctx.startBillingSession({
          budgetCents: args.budget_cents,
          reopenClosedSession: true,
        });
        return {sessionId: paid.sessionId, checkoutId: paid.checkoutId};
      },
    );
    const runQuery = lane.tool<{session_id: string; query_id: string}>(
      {name: 'run_query'},
      async (args, ctx) => {
        const res = await ctx.emitCharge({amountCents: 150, idempotencyKey: `${args.session_id}:${args.query_id}`});
        return {content: [{type: 'text', text: `${ctx.sessionId}:${res.kind}`}]};
      },
    );
    const finishResearch = lane.tool<{session_id: string}>(
      {name: 'finish_research'},
      async (_args, ctx) => {
        const closed = await ctx.close();
        return {content: [{type: 'text', text: closed.ok ? closed.checkout.checkoutId : closed.errorCode}]};
      },
    );

    const quoteOut = await quickQuote({symbol: 'NVDA'}, {caller: CALLER, threadId: 't_ignored'});
    expect(quoteOut.content[0]!.text).toMatch(/^NVDA:quick_quote:/);
    expect(openedSessions[0]!.sessionId).toMatch(/^quick_quote:/);
    expect(openedSessions[0]!.reopenClosedCart).toBe(true);

    const unfrozenClose = await finishResearch({session_id: 'sess_1'}, {caller: CALLER});
    expect(unfrozenClose.content[0]!.text).toBe('ap2_mandate_missing');

    const started = await startResearch({session_id: 'sess_1', budget_cents: 1000}, {caller: CALLER});
    expect(JSON.parse(started.content[0]!.text)).toEqual({sessionId: 'research:sess_1', checkoutId: 'chk_sess_1'});
    expect(openedSessions[1]).toEqual({sessionId: 'research:sess_1', reopenClosedCart: true});

    const queried = await runQuery({session_id: 'sess_1', query_id: 'q1'}, {caller: CALLER});
    expect(queried.content[0]!.text).toBe('research:sess_1:charge');

    const finished = await finishResearch({session_id: 'sess_1'}, {caller: CALLER});
    expect(finished.content[0]!.text).toBe('chk_sess_1');
    expect(closedIds).toEqual(['chk_single_1', 'chk_sess_1']);
  });

  it('fails closed when merchant billingSession selector or config.resolveBillingSession returns null instead of falling back to args.session_id', async () => {
    const mock = laneMock((on) => {
      on.service(CartService, {
        getCart: async (req) => ({
          outcome: {
            case: 'cart',
            value: create(CartSchema, {cartId: req.cartId, currency: 'USD', lineItems: []}),
          },
        }),
      });
    });

    type Extra = {caller: CallerIdentity; sessionId?: string; dbSessionId?: string | null};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_fail_closed', clientSecret: 'mcps_test_fail_closed',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
      resolveBillingSession: (ctx) => ctx.dbSessionId ?? null,
    });

    const fromConfig = lane.tool<{session_id?: string}>(
      {name: 'from_config'},
      async (_args, ctx) => {
        const st = await ctx.sessionStatus();
        return {content: [{type: 'text', text: st.sessionId}]};
      },
    );
    const fromTool = lane.tool<{session_id?: string}>(
      {name: 'from_tool', billingSession: (_args, extra) => extra.dbSessionId ?? null},
      async (_args, ctx) => {
        const st = await ctx.sessionStatus();
        return {content: [{type: 'text', text: st.sessionId}]};
      },
    );

    await expect(
      fromConfig({session_id: 'llm_spoofed'}, {caller: CALLER, sessionId: 'mcp_sess', dbSessionId: null}),
    ).rejects.toThrow(TypeError);
    await expect(
      fromTool({session_id: 'llm_spoofed'}, {caller: CALLER, sessionId: 'mcp_sess', dbSessionId: null}),
    ).rejects.toThrow(TypeError);

    expect((await fromConfig({session_id: 'llm_spoofed'}, {caller: CALLER, dbSessionId: 'db_session_7'})).content[0]!.text).toBe(
      'db_session_7',
    );
  });

  it('supports swappable BillingSession handles across client code and lane.tool, invalidating session-derived checkouts on swap', async () => {
    const authOld = await makeAuthorizedCheckout('chk_old', 'sess_old', []);
    const authNew = await makeAuthorizedCheckout('chk_new', 'sess_new', []);
    const seen: string[] = [];

    const mock = laneMock((on) => {
      on.service(CartService, {
        getCart: async (req) => {
          seen.push(`getCart:${req.cartId}`);
          return {
            outcome: {
              case: 'cart',
              value: create(CartSchema, {
                cartId: req.cartId,
                currency: 'USD',
                checkoutId: req.cartId === 'sess_old' ? 'chk_old' : 'chk_new',
                lineItems: [],
              }),
            },
          };
        },
      });
      on.service(CheckoutService, {
        getCheckout: async (req) => {
          seen.push(`getCheckout:${req.checkoutId}`);
          return {
            outcome: {
              case: 'read',
              value: {checkout: req.checkoutId === 'chk_old' ? authOld.checkout : authNew.checkout},
            },
          };
        },
        closeCheckout: async (req) => {
          seen.push(`close:${req.checkoutId}`);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: req.checkoutId === 'chk_old' ? authOld.cartHash : authNew.cartHash,
                paymentMandateId: `pm_${req.checkoutId}`,
                confirmedAt: instantToProto(instantFromUnixSeconds(NOW), 'confirmed_at'),
                checkout: {
                  ...(req.checkoutId === 'chk_old' ? authOld.checkout : authNew.checkout),
                  state: CheckoutState.CLOSED,
                },
              },
            },
          };
        },
      });
    });

    type Extra = {caller: CallerIdentity; billingSession?: BillingSession};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_session_swap', clientSecret: 'mcps_test_session_swap',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    expect(() => lane.as(CALLER).billingSession(' ')).toThrow(TypeError);
    const externalSession = lane.as(CALLER).billingSession('sess_old');
    expect(() => externalSession.setSessionId('')).toThrow(TypeError);
    await expect(externalSession.items.call({...externalSession} as BillingSession)).rejects.toThrow(TypeError);

    const swapAndClose = lane.tool<{next_session: string}>(
      {name: 'swap_and_close', billingSession: (_args, extra) => extra.billingSession},
      async (args, ctx) => {
        expect(ctx.billingSession()).toBe(externalSession);
        const firstCheckout = await ctx.getCheckout();
        expect(firstCheckout?.checkoutId).toBe('chk_old');
        ctx.setSessionId(args.next_session);
        expect(externalSession.sessionId).toBe('sess_new');
        expect(ctx.checkoutId).toBeNull();
        const closed = await ctx.close();
        return {content: [{type: 'text', text: closed.ok ? closed.checkout.checkoutId : 'err'}]};
      },
    );

    const out = await swapAndClose({next_session: 'sess_new'}, {caller: CALLER, billingSession: externalSession});
    expect(out.content[0]!.text).toBe('chk_new');
    expect(seen).toEqual(['getCart:sess_old', 'getCheckout:chk_old', 'getCart:sess_new', 'close:chk_new']);
  });
});
