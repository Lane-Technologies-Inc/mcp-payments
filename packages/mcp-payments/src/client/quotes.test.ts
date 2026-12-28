import {create} from '@bufbuild/protobuf';
import {createConnectRouter, type ServiceImpl} from '@connectrpc/connect';
import {createFetchHandler} from '@connectrpc/connect/protocol';
import {PaymentRequiredSchema, QuoteLedgerService, Scope, type PutLineRequest} from '@getonlane/mcp-payments-proto/ledger/v1';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {WireError} from '../lib/proto.js';
import {ledgerChannel} from '../transport/ledger.js';
import {GUEST_REF, SANDBOX_TRY} from './guest.js';
import {agentResult, createLanePayments, type LanePayments, type LaneQuotesConfig, type VariablePrice} from './quotes.js';

afterEach(() => vi.useRealTimers());

function ledgerMockFetch(impl: Partial<ServiceImpl<typeof QuoteLedgerService>>): typeof fetch {
  const router = createConnectRouter();
  router.service(QuoteLedgerService, impl);
  const handlers = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const handler = handlers.get(new URL(req.url).pathname);
    return handler ? handler(req) : new Response('no route', {status: 404});
  }) as typeof fetch;
}

export function typedCharge() {
  const lane = createLanePayments<{caller: string}>({clientId: 'mcpc_x', clientSecret: 'mcps_test_x'});
  // @ts-expect-error a fixed price has no charge
  lane.paidTool({name: 'f', price: {fixed: 1}}, (_a: object, paid) => paid.charge(1));
  // @ts-expect-error an integer-cent fixed shorthand has no charge
  lane.paidTool({name: 'n', price: 500}, (_a: object, paid) => paid.charge(1));
  // @ts-expect-error a dynamic integer-cent fixed shorthand has no charge
  lane.paidTool({name: 'dn', price: (a: {pages: number}) => a.pages * 100}, (_a, paid) => paid.charge(1));
  lane.paidTool({name: 'report', title: 'Report', description: 'PDF', price: 500}, (a: {id: string}) => ({id: a.id}));
  lane.paidTool({name: 'seats', line: {title: 'Seat', quantity: 2}, price: 250}, () => 'ok');
  // @ts-expect-error a metered price takes {usage}
  lane.paidTool({name: 'm', price: {metered: {unit: 'q', rateCents: 1, estimateUnits: 1}}}, (_a: object, paid) => paid.charge(5));
  // @ts-expect-error a variable price takes cents
  lane.paidTool({name: 'v', price: {variable: {estimateCents: 1}}}, (_a: object, paid) => paid.charge({usage: 1}));
  lane.paidTool({name: 'v', price: {variable: {estimateCents: 1}}}, async (_a: object, paid) => ({admitted: (await paid.charge(1)).admitted}));
  const quote = lane.fromContext({caller: 'a'}).quote('x');
  const defaultCart = lane.fromContext({caller: 'a'}).quote();
  // @ts-expect-error a quote of unknown price kinds needs the line key
  void quote.deliver((paid) => paid.charge(1).then(() => 'x'));
  void quote.deliver((paid) => paid.charge(1, 'line').then(() => 'x'));
  void quote.deliver<VariablePrice>((paid) => paid.charge(1).then(() => 'x'));
  void defaultCart.items();
}

describe('agentResult', () => {
  it('answers the output of an ok answer as the tool result, and every other answer as its JSON with isError on an error', () => {
    expect(agentResult({status: 'ok', output: {a: 1}, receipt: null})).toEqual({content: [{type: 'text', text: '{"a":1}'}], structuredContent: {a: 1}});
    const pr = {status: 'payment_required', checkout_id: 'chk', revision: 0, approval_url: 'https://pay.example/checkouts/x', requested_budget_cents: 100} as const;
    expect(agentResult(pr)).toEqual({content: [{type: 'text', text: JSON.stringify(pr)}], structuredContent: pr});
    expect(agentResult({status: 'error', isError: true, error: 'caller_unauthenticated'}).isError).toBe(true);
    expect(agentResult({status: 'declined', isError: true}).isError).toBe(true);
  });
});

describe('quote surface call id enforcement and default cart', () => {
  type Ctx = {caller?: {sub: string} | null; sessionId?: string; requestId?: string | number; mcpReq?: {id?: string | number}; callId?: string};

  it('refuses metered and variable paidTool without a call id or unit before sending any RPC', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(input instanceof Request ? input.url : String(input));
      return new Response(null, {status: 500});
    }) as typeof fetch;
    const lane = createLanePayments<Ctx>({
      clientId: 'mcpc_q',
      clientSecret: 'mcps_test_q',
      fetchImpl,
      resolveCaller: (ctx) => ctx.caller ?? null,
    });
    let runs = 0;
    const metered = lane.paidTool({name: 'search', price: {metered: {unit: 'query', rateCents: 2, estimateUnits: 1}}}, () => {
      runs++;
      return 'ok';
    });
    const variable = lane.paidTool({name: 'summarize', price: {variable: {estimateCents: 25}}}, () => {
      runs++;
      return 'ok';
    });
    const alice = {sub: 'usr_alice'};
    for (const tool of [metered, variable]) {
      for (const ctx of [{caller: alice}, {caller: alice, requestId: 1}, {caller: alice, mcpReq: {id: 1}}, {caller: alice, sessionId: 's1'}]) {
        const err = await tool({}, ctx).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TypeError);
        expect(err).toMatchObject({code: 'invalid_request'});
        const message = (err as Error).message;
        expect(message).toContain('resolveCallId');
        expect(message).toContain('unit');
        expect(message).not.toMatch(/\b(npx|npm|pnpm|lane-cli|cli)\b/i);
      }
    }
    expect(calls).toEqual([]);
    expect(runs).toBe(0);

    const blankResolve = createLanePayments<Ctx>({
      clientId: 'mcpc_q',
      clientSecret: 'mcps_test_q',
      fetchImpl,
      resolveCaller: (ctx) => ctx.caller ?? null,
      resolveCallId: (ctx) => ctx.callId,
    });
    const blankTool = blankResolve.paidTool({name: 'search', price: {metered: {unit: 'query', rateCents: 2, estimateUnits: 1}}}, () => 'ok');
    for (const callId of [undefined, '', '   ']) {
      await expect(blankTool({}, {caller: alice, ...(callId !== undefined ? {callId} : {})})).rejects.toMatchObject({
        name: 'TypeError',
        code: 'invalid_request',
      });
    }
    expect(calls).toEqual([]);
  });

  it('returns caller_unauthenticated before checking the call id when there is no caller', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(input instanceof Request ? input.url : String(input));
      return new Response(null, {status: 500});
    }) as typeof fetch;
    const lane = createLanePayments<Ctx>({
      clientId: 'mcpc_q',
      clientSecret: 'mcps_test_q',
      fetchImpl,
      resolveCaller: (ctx) => ctx.caller ?? null,
    });
    const metered = lane.paidTool({name: 'search', price: {metered: {unit: 'query', rateCents: 2, estimateUnits: 1}}}, () => 'ok');
    const refused = await metered({}, {caller: null});
    expect(refused).toMatchObject({isError: true, structuredContent: {status: 'error', error: 'caller_unauthenticated'}});
    expect(calls).toEqual([]);
  });

  it('defaults fromContext(ctx).quote() to cart@default, rejects empty or whitespace quoteId, and trims non-empty quoteId', async () => {
    const lane = createLanePayments<Ctx>({
      clientId: 'mcpc_q',
      clientSecret: 'mcps_test_q',
      resolveCaller: (ctx) => ctx.caller ?? null,
    });
    const unauthenticated = await lane.fromContext({caller: null}).quote().items();
    expect(unauthenticated.quoteId).toBe('cart@default');
    await expect(lane.fromContext({caller: null}).quote('session-7').items()).resolves.toMatchObject({quoteId: 'session-7'});
    await expect(lane.fromContext({caller: null}).quote('  session-7  ').items()).resolves.toMatchObject({quoteId: 'session-7'});
    expect(() => lane.fromContext({caller: null}).quote('')).toThrow(TypeError);
    expect(() => lane.fromContext({caller: null}).quote('   ')).toThrow(TypeError);
  });

  it('rejects unsafe approvalUrl values on ledger reserve and charge budget_exhausted', async () => {
    const unsafeUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://pay.example/approve/1',
      'https://user:pass@pay.example/approve/1',
      '',
    ];
    for (const approvalUrl of unsafeUrls) {
      const fetchImpl = ledgerMockFetch({
        reserve: async () => ({
          result: {
            case: 'paymentRequired' as const,
            value: create(PaymentRequiredSchema, {
              checkoutId: 'chk_1',
              revision: 1,
              approvalUrl,
              requestedBudgetCents: 1000n,
              revisionJws: 'hdr.pay.sig',
            }),
          },
        }),
        charge: async () => ({
          result: {
            case: 'budgetExhausted' as const,
            value: {
              leftCents: 0n,
              then: {
                case: 'paymentRequired' as const,
                value: create(PaymentRequiredSchema, {
                  checkoutId: 'chk_1',
                  revision: 2,
                  approvalUrl,
                  requestedBudgetCents: 2000n,
                  revisionJws: 'hdr.pay.sig',
                }),
              },
            },
          },
        }),
      });
      const ch = ledgerChannel({clientId: 'mcpc_q', clientSecret: 'mcps_test_q', fetchImpl});
      await expect(ch.reserve({sub: 'usr_alice'}, 'q1', 'tok_1', {scope: 'call'})).rejects.toThrow(WireError);
      await expect(ch.charge({sub: 'usr_alice'}, 'chk_1', 'u_1', 'o_1', {cents: 500})).rejects.toThrow(WireError);
    }

    for (const approvalUrl of ['https://pay.example/approve/1', 'http://localhost:3000/approve/1']) {
      const fetchImpl = ledgerMockFetch({
        reserve: async () => ({
          result: {
            case: 'paymentRequired' as const,
            value: create(PaymentRequiredSchema, {
              checkoutId: 'chk_1',
              revision: 1,
              approvalUrl,
              requestedBudgetCents: 1000n,
              revisionJws: 'hdr.pay.sig',
            }),
          },
        }),
      });
      const ch = ledgerChannel({clientId: 'mcpc_q', clientSecret: 'mcps_test_q', fetchImpl});
      await expect(ch.reserve({sub: 'usr_alice'}, 'q1', 'tok_1', {scope: 'call'})).resolves.toMatchObject({
        status: 'payment_required',
        approvalUrl,
      });
    }
  });
});

describe('quote paidTool ergonomics, guest sandbox continuations, and SANDBOX_TRY', () => {
  type MetaCtx = {
    caller?: {sub: string} | null;
    sessionId?: string;
    _meta?: Record<string, unknown>;
    mcpReq?: {_meta?: Record<string, unknown>};
  };

  const creds = {clientId: 'mcpc_local', clientSecret: 'mcps_test_local', resource: new URL('https://merchant.example/mcp')};
  const guestResolver = (_ctx: MetaCtx, lane: Pick<LanePayments<MetaCtx>, 'guestCaller'>) => lane.guestCaller();

  function mockFixedLedger() {
    const puts: PutLineRequest[] = [];
    const checkouts = new Map<string, {sub: string; quoteId: string; approved: boolean; closed: boolean; lineKey: string; cents: bigint}>();
    let seq = 0;

    const findFor = (sub: string, quoteId: string) =>
      [...checkouts.entries()].find(([, v]) => v.sub === sub && v.quoteId === quoteId);

    const fetchImpl = ledgerMockFetch({
      putLine: async (req) => {
        puts.push(req);
        const sub = req.caller!.sub;
        const found = findFor(sub, req.quoteId);
        if (found?.[1].closed) {
          return {
            result: {
              case: 'completed' as const,
              value: {orderId: `ord_${found[0]}`, proofHash: 'sha256:done', outputStored: false},
            },
            quote: {checkoutId: found[0], state: 'closed', items: [], limitCents: 0n, owedCents: 0n, earmarkedCents: 0n, started: false},
          };
        }
        const cents = req.change.case === 'line' && req.change.value.price?.kind.case === 'fixed'
          ? req.change.value.price.kind.value.amountCents
          : 0n;
        let checkoutId = found?.[0];
        if (!checkoutId) {
          checkoutId = `chk_${++seq}`;
          checkouts.set(checkoutId, {sub, quoteId: req.quoteId, approved: false, closed: false, lineKey: req.key, cents});
        }
        return {
          result: {case: 'changed' as const, value: {status: 'added', lineId: 'li_1', checkoutId}},
          quote: {checkoutId, state: 'open', items: [], limitCents: cents, owedCents: 0n, earmarkedCents: 0n, started: false},
        };
      },
      getQuote: async (req) => {
        const found = findFor(req.caller!.sub, req.quoteId);
        return {
          quote: {
            checkoutId: found?.[0],
            state: found?.[1].closed ? 'closed' : 'open',
            items: [],
            limitCents: found?.[1].cents ?? 0n,
            owedCents: 0n,
            earmarkedCents: 0n,
            started: false,
          },
        };
      },
      reserve: async (req) => {
        const found = findFor(req.caller!.sub, req.quoteId);
        if (!found) return {result: {case: 'refused' as const, value: {code: 'empty_quote'}}};
        const [checkoutId, state] = found;
        if (state.closed) {
          return {
            result: {
              case: 'completed' as const,
              value: {orderId: `ord_${checkoutId}`, proofHash: 'sha256:done', outputStored: false},
            },
          };
        }
        if (!state.approved) {
          return {
            result: {
              case: 'paymentRequired' as const,
              value: create(PaymentRequiredSchema, {
                checkoutId,
                revision: 1,
                approvalUrl: `https://checkout.getonlane.com/pay/${checkoutId}`,
                requestedBudgetCents: state.cents,
                revisionJws: 'hdr.pay.sig',
              }),
            },
          };
        }
        return {
          result: {
            case: 'reserved' as const,
            value: {
              checkoutId,
              scope: Scope.CALL,
              owner: 'own_1',
              units: [{
                unitId: 'u_1',
                key: state.lineKey,
                unitKey: 'u_key',
                title: 'Item',
                price: {kind: {case: 'fixed' as const, value: {amountCents: state.cents}}},
                version: 1,
                totalCents: state.cents,
              }],
            },
          },
        };
      },
      finish: async (req) => {
        const state = checkouts.get(req.checkoutId);
        return {
          result: {
            case: 'finished' as const,
            value: {billedCents: state?.cents ?? 0n, owedCents: state?.cents ?? 0n, limitCents: state?.cents ?? 0n, receiptJws: 'h.p.s'},
          },
        };
      },
      closeQuote: async (req) => {
        const found = findFor(req.caller!.sub, req.quoteId);
        if (!found) return {result: {case: 'refused' as const, value: {code: 'not_found'}}};
        const [checkoutId, state] = found;
        state.closed = true;
        return {
          result: {
            case: 'closed' as const,
            value: {checkoutId, orderId: `ord_${checkoutId}`, capturedCents: state.cents, dropped: [], released: [], confirmationJws: 'h.p.s'},
          },
        };
      },
      release: async () => ({result: {case: 'released' as const, value: {}}}),
    });

    const approve = (checkoutId: string) => {
      checkouts.get(checkoutId)!.approved = true;
    };
    return {fetchImpl, puts, checkouts, approve};
  }

  it('supports integer-cent shorthand, dynamic integer-cent pricing, static title/description/line, and quantity > 1', async () => {
    const mock = mockFixedLedger();
    const lane = createLanePayments<MetaCtx>({
      ...creds,
      fetchImpl: mock.fetchImpl,
      resolveCaller: () => ({sub: 'usr_alice'}),
    });

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => lane.paidTool({name: 'bad', price: bad}, () => 'x')).toThrow(RangeError);
    }
    const dynamicBad = lane.paidTool({name: 'dyn_bad', price: (a: {n: number}) => a.n}, () => 'x');
    await expect(dynamicBad({n: -5}, {})).rejects.toThrow(RangeError);

    const simple = lane.paidTool({name: 'report', title: 'Full Report', description: 'PDF summary', price: 500}, () => 'ok');
    const first = await simple({}, {});
    expect(first.structuredContent).toMatchObject({status: 'payment_required', requested_budget_cents: 500});
    expect(mock.puts[0]?.change.case).toBe('line');
    if (mock.puts[0]?.change.case === 'line') {
      expect(mock.puts[0].change.value.title).toBe('Full Report');
      expect(mock.puts[0].change.value.description).toBe('PDF summary');
      expect(mock.puts[0].change.value.quantity).toBe(1n);
      expect(mock.puts[0].change.value.price?.kind).toMatchObject({case: 'fixed', value: {amountCents: 500n}});
    }

    const multiQty = lane.paidTool({name: 'pages', line: {title: 'Translated Page', quantity: 3}, price: {fixed: 400}}, () => 'ok');
    const second = await multiQty({}, {});
    expect(second.structuredContent).toMatchObject({status: 'payment_required', requested_budget_cents: 1200});
    if (mock.puts[1]?.change.case === 'line') {
      expect(mock.puts[1].change.value.title).toBe('Translated Page');
      expect(mock.puts[1].change.value.quantity).toBe(3n);
      expect(mock.puts[1].change.value.price?.kind).toMatchObject({case: 'fixed', value: {amountCents: 1200n}});
    }

    const dynamic = lane.paidTool(
      {name: 'bundle', description: 'Dynamic pack', price: (a: {count: number}) => a.count * 250},
      () => 'ok',
    );
    const third = await dynamic({count: 4}, {});
    expect(third.structuredContent).toMatchObject({status: 'payment_required', requested_budget_cents: 1000});
    if (mock.puts[2]?.change.case === 'line') {
      expect(mock.puts[2].change.value.title).toBe('bundle');
      expect(mock.puts[2].change.value.description).toBe('Dynamic pack');
      expect(mock.puts[2].change.value.price?.kind).toMatchObject({case: 'fixed', value: {amountCents: 1000n}});
    }
  });

  it('isolates guest checkouts, resumes only the signed checkout across restarts, and rejects tampering/expiry/overrides', async () => {
    const mock = mockFixedLedger();
    const run = vi.fn(() => 'delivered');
    const makeTool = (overrides: Partial<LaneQuotesConfig<MetaCtx>> = {}, name = 'report') =>
      createLanePayments<MetaCtx>({...creds, fetchImpl: mock.fetchImpl, ...overrides, resolveCaller: guestResolver}).paidTool(
        {name, price: 25},
        run,
      );

    const call = makeTool();
    const args = {item: 'sample'};
    const first = await call(args, {sessionId: 'same'});
    const second = await call(args, {sessionId: 'same'});
    const [a, b] = [...mock.checkouts.entries()];
    expect(a![1].sub).toMatch(/^guest:/);
    expect(a![1].sub).not.toBe(b![1].sub);
    const ref = first._meta?.[GUEST_REF];
    expect(typeof ref).toBe('string');
    expect(JSON.stringify(first.content)).not.toContain(ref as string);
    expect(JSON.stringify(first)).not.toContain(creds.clientSecret);
    expect(second._meta).not.toEqual(first._meta);

    expect((await makeTool()(args, {mcpReq: {_meta: first._meta}}))._meta).toEqual(first._meta);
    expect(run).not.toHaveBeenCalled();

    mock.approve(a![0]);
    await call(args, {_meta: second._meta});
    expect(run).not.toHaveBeenCalled();

    const delivered = await makeTool()(args, {_meta: first._meta});
    expect(delivered.content[0]?.text).toBe('delivered');
    expect(run).toHaveBeenCalledTimes(1);

    const replay = await makeTool()(args, {_meta: first._meta});
    expect(replay.structuredContent).toMatchObject({status: 'completed', order_id: `ord_${a![0]}`});
    expect(run).toHaveBeenCalledTimes(1);

    const spyFetch = vi.fn(mock.fetchImpl);
    const guarded = makeTool({fetchImpl: spyFetch});
    for (const bad of [null, '', 1, `x${ref as string}`, `${ref as string}a`, `${ref as string}.`, (ref as string).split('.')[0]]) {
      expect((await guarded(args, {_meta: {[GUEST_REF]: bad}})).isError).toBe(true);
    }
    expect((await guarded({item: 'other'}, {_meta: first._meta})).isError).toBe(true);
    expect((await makeTool({fetchImpl: spyFetch}, 'other')(args, {_meta: first._meta})).isError).toBe(true);
    expect((await makeTool({fetchImpl: spyFetch, resource: new URL('https://other.example/mcp')})(args, {_meta: first._meta})).isError).toBe(true);
    expect((await makeTool({fetchImpl: spyFetch, clientSecret: 'mcps_test_other'})(args, {_meta: first._meta})).isError).toBe(true);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 86_400_000);
    expect((await guarded(args, {_meta: first._meta})).isError).toBe(true);
    expect(spyFetch).not.toHaveBeenCalled();
    vi.useRealTimers();

    const otherLane = createLanePayments<MetaCtx>({...creds, fetchImpl: spyFetch});
    for (const blocked of [
      createLanePayments<MetaCtx>({...creds, fetchImpl: spyFetch, resolveCaller: () => otherLane.guestCaller()}),
      createLanePayments<MetaCtx>({...creds, fetchImpl: spyFetch, headers: {Authorization: 'override'}, resolveCaller: guestResolver}),
      createLanePayments<MetaCtx>({...creds, fetchImpl: spyFetch, headers: () => ({}), resolveCaller: guestResolver}),
    ]) {
      expect((await blocked.paidTool({name: 'report', price: 25}, () => 'bad')(args, {})).isError).toBe(true);
    }

    const guestOnly = createLanePayments<MetaCtx>({...creds, fetchImpl: spyFetch, resolveCaller: guestResolver});
    expect(await guestOnly.fromContext({}).caller()).toBeNull();
    expect((await guestOnly.paidTool({name: 'sub', price: {recurring: {cents: 500, frequency: 'MONTHLY'}}}, () => 'bad')({}, {})).isError).toBe(true);
    expect((await guestOnly.paidTool({name: 'meter', price: {variable: {estimateCents: 10}}}, () => 'bad')({}, {sessionId: 's'})).isError).toBe(true);
    expect(spyFetch).not.toHaveBeenCalled();

    const singleArg = vi.fn((_ctx: MetaCtx) => ({sub: 'account:1'}));
    const authLane = createLanePayments<MetaCtx>({...creds, fetchImpl: mock.fetchImpl, resolveCaller: singleArg});
    const ctx: MetaCtx = {_meta: {[GUEST_REF]: 'fake'}};
    const authRes = await authLane.paidTool({name: 'report', price: 25}, () => 'ok')(args, ctx);
    expect(authRes._meta).toBeUndefined();
    expect(singleArg.mock.calls).toEqual([[ctx]]);
  });

  it('guards SANDBOX_TRY on live/non-fixed tools and stamps SANDBOX_TRY metadata across trial handoff and completion', async () => {
    const mock = mockFixedLedger();
    const spyFetch = vi.fn(mock.fetchImpl);

    const liveLane = createLanePayments<MetaCtx>({
      ...creds,
      clientSecret: 'mcps_live_secret',
      fetchImpl: spyFetch,
      resolveCaller: guestResolver,
    });
    expect(liveLane.guestCaller()).toBeNull();
    const liveRun = vi.fn(() => 'bad');
    const liveTrial = await liveLane.paidTool({name: 'report', price: 25}, liveRun)({}, {_meta: {[SANDBOX_TRY]: true}});
    expect(liveTrial).toMatchObject({isError: true, structuredContent: {error: 'environment_mismatch'}});
    expect(liveRun).not.toHaveBeenCalled();

    const sandboxLane = createLanePayments<MetaCtx>({...creds, fetchImpl: spyFetch, resolveCaller: guestResolver});
    expect(sandboxLane.guestCaller()).not.toBeNull();
    const varTrial = await sandboxLane.paidTool({name: 'var', price: {variable: {estimateCents: 10}}}, () => 'bad')(
      {},
      {_meta: {[SANDBOX_TRY]: true}},
    );
    expect(varTrial).toMatchObject({isError: true, structuredContent: {error: 'environment_mismatch'}});
    const recTrial = await sandboxLane.paidTool({name: 'rec', price: {recurring: {cents: 500, frequency: 'MONTHLY'}}}, () => 'bad')(
      {},
      {_meta: {[SANDBOX_TRY]: true}},
    );
    expect(recTrial).toMatchObject({isError: true, structuredContent: {error: 'environment_mismatch'}});
    expect(spyFetch).not.toHaveBeenCalled();

    const trialTool = sandboxLane.paidTool({name: 'report', price: 25}, () => ({delivered: true}));
    const first = await trialTool({q: 1}, {_meta: {[SANDBOX_TRY]: true}});
    const [checkoutId] = [...mock.checkouts.keys()];
    expect(first._meta).toEqual({
      [GUEST_REF]: expect.any(String),
      [SANDBOX_TRY]: {checkout_id: checkoutId, approval_url: `https://checkout.getonlane.com/pay/${checkoutId}`},
    });

    const wrongId = await trialTool({q: 1}, {
      _meta: {[SANDBOX_TRY]: true, 'lane/checkoutId': 'chk_other', [GUEST_REF]: first._meta![GUEST_REF]},
    });
    expect(wrongId.isError).toBe(true);

    mock.approve(checkoutId!);
    const done = await trialTool({q: 1}, {
      _meta: {[SANDBOX_TRY]: true, 'lane/checkoutId': checkoutId, [GUEST_REF]: first._meta![GUEST_REF]},
    });
    expect(done.structuredContent).toEqual({delivered: true});
    expect(done._meta).toEqual({
      [SANDBOX_TRY]: {checkout_id: checkoutId, order_id: `ord_${checkoutId}`},
    });
  });
});
