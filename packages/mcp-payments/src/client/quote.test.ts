import {create} from '@bufbuild/protobuf';
import {
  BillingService,
  QuoteSchema,
  QuoteService,
  CheckoutService,
  CheckoutState,
  CloseStatus,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {CheckoutSessionStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {createLanePayments, PaymentNotAdmitted, type Quote, type CallerIdentity} from '../index.js';
import {FixedPrice, VariablePrice} from '../line-items/prices.js';
import {generateLaneKeyPair} from '../signing.js';
import {type OpenPaymentMandate} from '../ap2.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import {instantToProto} from '../lib/proto.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {ChargeReceipt, PaymentReceiptMandate} from '../mandates/receipts.js';
import {frozenAnswer, laneMock} from '../../fixtures/lane-mock.fixture.js';

const RESOURCE = new URL('https://shop.session.example/mcp');
const PROCESSOR = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const CALLER: CallerIdentity = {sub: 'buyer_session_1', clientResource: 'https://agent.example/client'};
const NOW = Math.floor(Date.now() / 1000);

async function makeAuthorizedCheckout(checkoutId: string, quoteId: string, lineItems: CartMandate['line_items']) {
  const [merchantKey, walletKey, procKey] = await Promise.all([
    generateLaneKeyPair({kid: `m_${checkoutId}`}),
    generateLaneKeyPair({kid: `w_${checkoutId}`}),
    generateLaneKeyPair({kid: `p_${checkoutId}`}),
  ]);
  const maximumTotalCents = lineItems.reduce((sum, l) => sum + l.price.expectedCents, 0) || 1000;
  const toolCall = {tool_name: 'run_session', args_hash: '0'.repeat(64)};
  const cartHash = await computeCartHash({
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
      quoteId: quoteId,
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

describe('stateless quotes and single paid-tool capture', () => {
  it('captures a quote in a single paidTool, resolves frozen checkouts on close, and keeps single-tool-call paidTools isolated', async () => {
    const authSession = await makeAuthorizedCheckout('chk_sess_1', 'research:sess_1', [
      {id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'metered', expected_cents: 1000, open: {max_cents_per_charge: 1_000_000}})},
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

    const openedSessions: Array<{quoteId: string; newCheckout: boolean}> = [];
    const closedIds: string[] = [];
    const frozenBySession = new Map<string, string>();

    const mock = laneMock((on) => {
      on.service(QuoteService, {
        getQuote: async (req) => ({
          outcome: {
            case: 'quote',
            value: create(QuoteSchema, {
              quoteId: req.quoteId,
              currency: 'USD',
              ...(frozenBySession.has(req.quoteId) ? {checkoutId: frozenBySession.get(req.quoteId)!} : {}),
              lineItems: [],
            }),
          },
        }),
        freezeQuote: async (req) => {
          openedSessions.push({quoteId: req.quoteId, newCheckout: req.newCheckout});
          if (req.quoteId.startsWith('research:')) {
            frozenBySession.set(req.quoteId, 'chk_sess_1');
            return frozenAnswer(req.quoteId, 'chk_sess_1');
          }
          return frozenAnswer(req.quoteId, 'chk_single_1');
        },
      });
      on.service(CheckoutService, {
        openCheckout: async (req) => ({outcome: {case: 'authorized', value: req.checkoutId === 'chk_sess_1' ? authSession : authSingle}}),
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
    });

    const quickQuote = lane.paidTool<{symbol: string}>(
      {name: 'quick_quote', price: new FixedPrice({amount_cents: 100})},
      async (args, paid) => ({
        content: [{type: 'text', text: `${args.symbol}:${paid.quoteId}`}],
      }),
    );

    const startResearch = lane.tool<{quote_id: string; budget_cents: number}>(
      {name: 'start_research'},
      async (args, ctx) => {
        const q = ctx.quote(`research:${args.quote_id}`);
        await q.freeze({budget: {expectedTotalCents: args.budget_cents}, newCheckout: true});
        const paid = await q.checkout();
        return {quoteId: paid.quoteId, checkoutId: paid.checkoutId};
      },
    );
    const runQuery = lane.tool<{quote_id: string; query_id: string}>(
      {name: 'run_query'},
      async (args, ctx) => {
        ctx.quote(`research:${args.quote_id}`);
        const res = await ctx.emitCharge({amountCents: 150, idempotencyKey: `${args.quote_id}:${args.query_id}`});
        return {content: [{type: 'text', text: `${ctx.quoteId}:${res.kind}`}]};
      },
    );
    const finishResearch = lane.tool<{quote_id: string}>(
      {name: 'finish_research'},
      async (args, ctx) => {
        ctx.quote(`research:${args.quote_id}`);
        const closed = await ctx.close();
        return {content: [{type: 'text', text: closed.ok ? closed.checkout.checkoutId : closed.errorCode}]};
      },
    );

    const quoteOut = await quickQuote({symbol: 'NVDA'}, {caller: CALLER, threadId: 't_ignored'});
    expect(quoteOut.content[0]!.text).toMatch(/^NVDA:quick_quote:/);
    expect(openedSessions[0]!.quoteId).toMatch(/^quick_quote:/);
    expect(openedSessions[0]!.newCheckout).toBe(true);

    const unfrozenClose = await finishResearch({quote_id: 'sess_1'}, {caller: CALLER});
    expect(unfrozenClose.content[0]!.text).toBe('checkout_not_approved');

    const started = await startResearch({quote_id: 'sess_1', budget_cents: 1000}, {caller: CALLER});
    expect(JSON.parse(started.content[0]!.text)).toEqual({quoteId: 'research:sess_1', checkoutId: 'chk_sess_1'});
    expect(openedSessions[1]).toEqual({quoteId: 'research:sess_1', newCheckout: true});

    const queried = await runQuery({quote_id: 'sess_1', query_id: 'q1'}, {caller: CALLER});
    expect(queried.content[0]!.text).toBe('research:sess_1:charge');

    const finished = await finishResearch({quote_id: 'sess_1'}, {caller: CALLER});
    expect(finished.content[0]!.text).toBe('chk_sess_1');
    expect(closedIds).toEqual(['chk_single_1', 'chk_sess_1']);
  });

  it('reads no quote id from the arguments or the MCP session: a handler names its quote with ctx.quote', async () => {
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        getQuote: async (req) => ({
          outcome: {
            case: 'quote',
            value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD', lineItems: []}),
          },
        }),
      });
    });

    type Extra = {caller: CallerIdentity; sessionId?: string; requestInfo?: {headers: Record<string, string>}};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_fail_closed', clientSecret: 'mcps_test_fail_closed',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const implicit = lane.tool<{quote_id?: string; checkout_id?: string}>({name: 'implicit'}, async (_args, ctx) => {
      const st = await ctx.quoteStatus();
      return {content: [{type: 'text', text: st.quoteId}]};
    });
    const named = lane.tool<{quote_id: string}>({name: 'named'}, async (args, ctx) => {
      const st = await ctx.quote(args.quote_id).status();
      return {content: [{type: 'text', text: st.quoteId}]};
    });

    const session = {caller: CALLER, sessionId: 'mcp_sess', requestInfo: {headers: {'mcp-session-id': 'mcp_sess'}}};
    await expect(implicit({quote_id: 'llm_spoofed', checkout_id: 'chk_spoofed'}, session)).rejects.toThrow(TypeError);
    expect((await named({quote_id: 'db_session_7'}, session)).content[0]!.text).toBe('db_session_7');
  });

  it('gives each quote its own immutable handle across client code and lane.tool', async () => {
    const authOld = await makeAuthorizedCheckout('chk_old', 'sess_old', []);
    const authNew = await makeAuthorizedCheckout('chk_new', 'sess_new', []);
    const seen: string[] = [];

    const mock = laneMock((on) => {
      on.service(QuoteService, {
        getQuote: async (req) => {
          seen.push(`getQuote:${req.quoteId}`);
          return {
            outcome: {
              case: 'quote',
              value: create(QuoteSchema, {
                quoteId: req.quoteId,
                currency: 'USD',
                checkoutId: req.quoteId === 'sess_old' ? 'chk_old' : 'chk_new',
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

    type Extra = {caller: CallerIdentity};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_session_swap', clientSecret: 'mcps_test_session_swap',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    expect(() => lane.as(CALLER).quote(' ')).toThrow(TypeError);
    const externalSession = lane.as(CALLER).quote('sess_old');
    expect('setQuoteId' in externalSession).toBe(false);
    await expect(externalSession.items.call({...externalSession} as Quote)).rejects.toThrow(TypeError);

    const nameAndClose = lane.tool<{first: string; next: string}>({name: 'name_and_close'}, async (args, ctx) => {
      const first = ctx.quote(args.first);
      expect(ctx.quote(args.first)).toBe(first);
      const firstCheckout = await ctx.getCheckout();
      expect(firstCheckout?.checkoutId).toBe('chk_old');
      const next = ctx.quote(args.next);
      expect(next).not.toBe(first);
      expect(first.quoteId).toBe('sess_old');
      expect(ctx.checkoutId).toBeNull();
      const closed = await ctx.close();
      return {content: [{type: 'text', text: closed.ok ? closed.checkout.checkoutId : 'err'}]};
    });

    const out = await nameAndClose({first: 'sess_old', next: 'sess_new'}, {caller: CALLER});
    expect(out.content[0]!.text).toBe('chk_new');
    expect(externalSession.quoteId).toBe('sess_old');
    expect(seen).toEqual(['getQuote:sess_old', 'getCheckout:chk_old', 'getQuote:sess_new', 'close:chk_new']);
  });
});

describe('the resource of a freeze', () => {
  it('sends the configured resource in the request and in x-lane-resource, and neither with the sandbox default', async () => {
    const resources: Array<string | undefined> = [];
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => {
          resources.push(req.resource);
          return frozenAnswer(req.quoteId, `chk_${req.quoteId}`);
        },
      });
    });
    const item = {item: {id: 'seat', title: 'Seat'}, price: new FixedPrice({amount_cents: 500})};
    const explicit = createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', resource: RESOURCE, fetchImpl: mock.fetch});
    await explicit.as(CALLER).quote('q_explicit').freeze(item);
    const implicit = createLanePayments({clientId: 'mcpc_1', clientSecret: 'mcps_test_1', fetchImpl: mock.fetch});
    await implicit.as(CALLER).quote('q_implicit').freeze(item);
    expect(resources).toEqual([RESOURCE.href, undefined]);
    expect(mock.sent.map((s) => s.headers.get('x-lane-resource'))).toEqual([RESOURCE.href, null]);
  });
});

describe('Quote.chargeStep idempotency and Quote.checkout contractHash', () => {
  it('resolves checkoutId before deriving the chargeStep idempotency key so retries on a fresh handle never double-bill', async () => {
    const auth = await makeAuthorizedCheckout('chk_step_1', 'q_step_1', [
      {id: 'usage', version: 1, title: 'Usage', quantity: 1, price: new VariablePrice({billing_terms: 'per step', expected_cents: 1000, open: {max_cents_per_charge: 1_000_000}})},
    ]);
    const emittedKeys: string[] = [];
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        getQuote: async (req) => ({
          outcome: {
            case: 'quote',
            value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD', checkoutId: 'chk_step_1', lineItems: []}),
          },
        }),
      });
      on.service(CheckoutService, {
        openCheckout: async () => ({
          outcome: {case: 'authorized', value: {checkout: auth.checkout, session: auth.session}},
        }),
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          const key = req.idempotencyKey ?? '';
          const duplicate = emittedKeys.includes(key);
          emittedKeys.push(key);
          const receipt = new ChargeReceipt({
            iss: RESOURCE.href,
            jti: 'rcp_step_1',
            iat: NOW,
            checkout_id: req.checkoutId,
            payment_mandate_id: 'pm_chk_step_1',
            line_item_id: req.lineItemId,
            amount_cents: Number(req.amountCents ?? 0n),
            idempotency_key: key,
          });
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate,
                chargeReceipt: {
                  jti: receipt.jti,
                  checkoutId: req.checkoutId,
                  paymentMandateId: 'pm_chk_step_1',
                  lineItemId: req.lineItemId,
                  amountCents: req.amountCents ?? 0n,
                  idempotencyKey: key,
                  iat: instantToProto(instantFromUnixSeconds(NOW), 'iat'),
                  jws: await signJws(auth.merchantKey, receipt),
                },
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments({clientId: 'mcpc_step', clientSecret: 'mcps_test_step', resource: RESOURCE, fetchImpl: mock.fetch});
    const warm = lane.as(CALLER).quote('q_step_1');
    await warm.checkout();
    await warm.chargeStep('step-a', {lineItemId: 'usage', amountCents: 250}, async () => 'done-1');

    const fresh = lane.as(CALLER).quote('q_step_1');
    expect(fresh.checkoutId).toBeNull();
    await fresh.chargeStep('step-a', {lineItemId: 'usage', amountCents: 250}, async () => 'done-2');
    await fresh.chargeStep('step-b', () => ({lineItemId: 'usage', amountCents: 125}), async () => 'done-3');

    expect(emittedKeys).toEqual(['chk_step_1:step-a', 'chk_step_1:step-a', 'chk_step_1:step-b']);
  });

  it('refuses chargeStep on an unfrozen quote with PaymentNotAdmitted before running work', async () => {
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        getQuote: async (req) => ({
          outcome: {
            case: 'quote',
            value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD', lineItems: []}),
          },
        }),
      });
    });

    const lane = createLanePayments({clientId: 'mcpc_unfrozen', clientSecret: 'mcps_test_unfrozen', resource: RESOURCE, fetchImpl: mock.fetch});
    let ran = 0;
    const beforeErr = await lane
      .as(CALLER)
      .quote('q_unfrozen')
      .chargeStep('step-1', {lineItemId: 'usage', amountCents: 100}, async () => {
        ran += 1;
        return 'nope';
      })
      .catch((e: unknown) => e);
    expect(beforeErr).toBeInstanceOf(PaymentNotAdmitted);
    expect((beforeErr as PaymentNotAdmitted).outcome).toMatchObject({errorCode: 'quote_not_frozen'});

    const afterErr = await lane
      .as(CALLER)
      .quote('q_unfrozen')
      .chargeStep('step-2', () => ({lineItemId: 'usage', amountCents: 100}), async () => {
        ran += 1;
        return 'nope';
      })
      .catch((e: unknown) => e);
    expect(afterErr).toBeInstanceOf(PaymentNotAdmitted);
    expect((afterErr as PaymentNotAdmitted).outcome).toMatchObject({errorCode: 'quote_not_frozen'});
    expect(ran).toBe(0);
  });

  it('attaches contractHash in Quote.checkout when tool matches the enclosing lane.tool and omits it for other tools', async () => {
    const auth = await makeAuthorizedCheckout('chk_contract_1', 'q_contract_1', [
      {id: 'seat', version: 1, title: 'Seat', quantity: 1, price: new FixedPrice({amount_cents: 500})},
    ]);
    const freezeHashes: Array<string | undefined> = [];
    const openBindings: Array<{tool: string; contractHash?: string} | undefined> = [];
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => {
          freezeHashes.push(req.toolBinding?.contractHash);
          return frozenAnswer(req.quoteId, 'chk_contract_1');
        },
        getQuote: async (req) => ({
          outcome: {
            case: 'quote',
            value: create(QuoteSchema, {quoteId: req.quoteId, currency: 'USD', checkoutId: 'chk_contract_1', lineItems: []}),
          },
        }),
      });
      on.service(CheckoutService, {
        openCheckout: async (req) => {
          openBindings.push(req.toolBinding ? {tool: req.toolBinding.tool, contractHash: req.toolBinding.contractHash} : undefined);
          return {outcome: {case: 'authorized', value: {checkout: auth.checkout, session: auth.session}}};
        },
      });
    });

    type Extra = {caller: CallerIdentity};
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_contract',
      clientSecret: 'mcps_test_contract',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });
    const run = lane.tool<{sku: string}>(
      {name: 'buy_seat', description: 'Buy a seat.'},
      async (args, ctx) => {
        const q = ctx.quote('q_contract_1');
        await q.freeze({tool: 'buy_seat', args, item: {id: 'seat', title: 'Seat'}, price: new FixedPrice({amount_cents: 500})});
        await q.checkout({tool: 'buy_seat', args});
        await q.checkout({tool: 'other_tool', args});
        return {content: [{type: 'text', text: 'ok'}]};
      },
    );

    await run({sku: 'A1'}, {caller: CALLER});
    expect(freezeHashes).toHaveLength(1);
    expect(freezeHashes[0]).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(openBindings).toEqual([
      {tool: 'buy_seat', contractHash: freezeHashes[0]},
      {tool: 'other_tool', contractHash: undefined},
    ]);
  });
});
