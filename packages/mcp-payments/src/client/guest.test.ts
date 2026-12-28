import {afterEach, describe, expect, it, vi} from 'vitest';
import {templateProcessor} from '../../fixtures/template-processor.fixture.js';
import {mcpAuthInfo} from '../../recipes/auth/mcp-auth-info.js';
import {createLanePayments, type LanePayments, type LanePaymentsConfig, type ResolveCaller} from '../index.js';

const resource = new URL('https://merchant.example/mcp');
const args = {item: 'sample'};
const tool = {name: 'report', price: 25};
const credentials = {clientId: 'mcpc_local', clientSecret: 'mcps_test_local'};
const guest = (_: unknown, lane: Pick<LanePayments, 'guestCaller'>) => lane.guestCaller();

afterEach(() => vi.useRealTimers());

describe('guest checkout', () => {
  it('isolates identical purchases and resumes only the signed checkout, even across server restarts', async () => {
    const p = await templateProcessor(resource);
    const run = vi.fn(() => 'delivered');
    const start = () => createLanePayments({...credentials, resource, fetchImpl: p.fetchImpl, resolveCaller: guest}).paidTool(tool, run);
    const call = start();
    const first = await call(args, {sessionId: 'same'});
    const second = await call(args, {sessionId: 'same'});
    const [a, b] = [...p.checkouts.values()];
    expect(a!.sub).toMatch(/^guest:/);
    expect(a!.sub).not.toBe(b!.sub);
    const ref = first._meta?.['lane/guestRef'];
    expect(ref).toEqual(expect.any(String));
    expect(JSON.stringify(first.content)).not.toContain(ref);
    expect(JSON.stringify(first)).not.toContain(credentials.clientSecret);
    expect(second._meta).not.toEqual(first._meta);
    expect((await start()(args, {mcpReq: {_meta: first._meta}}))._meta).toEqual(first._meta);
    expect(run).not.toHaveBeenCalled();
    await p.approve(a!.checkoutId);
    await call(args, {_meta: second._meta});
    expect(run).not.toHaveBeenCalled();
    const result = await start()(args, {_meta: first._meta});
    expect(result.content[0]?.text).toBe('delivered');
    expect(p.closes).toEqual([expect.objectContaining({checkoutId: a!.checkoutId})]);
    expect(a!.charges).toHaveLength(1);
    expect((await start()(args, {_meta: first._meta})).isError).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(p.freezes).toHaveLength(2);
  });

  it('rejects tampering, expiry, changed arguments, tool, resource or secret before processor calls', async () => {
    const p = await templateProcessor(resource);
    const fetchImpl = vi.fn(p.fetchImpl);
    const build = (overrides: LanePaymentsConfig = {}, name = tool.name) =>
      createLanePayments({...credentials, resource, fetchImpl, ...overrides, resolveCaller: guest}).paidTool({...tool, name}, () => 'bad');
    const call = build();
    const {_meta} = await call(args, {});
    const ref = _meta!['lane/guestRef'] as string;
    fetchImpl.mockClear();
    for (const bad of [null, '', 1, 'x' + ref, ref + 'a', ref + '.', ref.split('.')[0]]) {
      expect((await call(args, {_meta: {'lane/guestRef': bad}})).isError).toBe(true);
    }
    expect((await call({item: 'other'}, {_meta})).isError).toBe(true);
    expect((await build({}, 'other')(args, {_meta})).isError).toBe(true);
    expect((await build({resource: new URL('https://other.example')})(args, {_meta})).isError).toBe(true);
    expect((await build({clientSecret: 'mcps_test_other'})(args, {_meta})).isError).toBe(true);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 86_400_000);
    expect((await call(args, {_meta})).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps unauthenticated calls denied by default and ignores guest metadata for normal authentication', async () => {
    const p = await templateProcessor(resource);
    const config = {...credentials, resource, fetchImpl: p.fetchImpl};
    const ctx = {_meta: {'lane/guestRef': 'fake'}};
    const run = vi.fn(() => 'delivered');
    expect((await createLanePayments(config).paidTool(tool, run)(args, ctx)).isError).toBe(true);
    const resolveCaller = vi.fn((_ctx: unknown) => ({sub: 'account:1'}));
    const authenticated = createLanePayments({...config, resolveCaller});
    const result = await authenticated.paidTool(tool, run)(args, ctx);
    expect(result._meta).toBeUndefined();
    expect(resolveCaller.mock.calls).toEqual([[ctx]]);
    expect(p.only().sub).toBe('account:1');
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps the existing config callback callable and assignable as ResolveCaller', async () => {
    type Context = {user: string};
    const config: LanePaymentsConfig<Context> = {resolveCaller: ctx => ({sub: ctx.user})};
    const original: ResolveCaller<Context> = config.resolveCaller!;
    const ctx = {user: 'existing'};
    expect(await config.resolveCaller!(ctx)).toEqual({sub: ctx.user});
    expect(await original(ctx)).toEqual({sub: ctx.user});
  });

  it('blocks a guest from another engine and refuses authorization overrides before any RPC', async () => {
    const p = await templateProcessor(resource);
    const config = {...credentials, resource, fetchImpl: p.fetchImpl};
    const other = createLanePayments(config);
    for (const lane of [
      createLanePayments({...config, resolveCaller: () => other.guestCaller()}),
      createLanePayments({...config, headers: {Authorization: 'override'}, resolveCaller: guest}),
      createLanePayments({...config, headers: () => ({}), resolveCaller: guest}),
    ]) {
      expect((await lane.paidTool(tool, () => 'bad')(args, {})).isError).toBe(true);
    }
    expect(p.freezes).toHaveLength(0);
  });

  it('refuses overlapping guest retries before they can both deliver', async () => {
    const p = await templateProcessor(resource);
    const run = vi.fn(() => 'delivered');
    const start = () => createLanePayments({...credentials, resource, fetchImpl: p.fetchImpl, resolveCaller: guest}).paidTool(tool, run);
    const {_meta} = await start()(args, {});
    await p.approve(p.only().checkoutId);
    const results = await Promise.all([start()(args, {_meta}), start()(args, {_meta})]);
    expect(run).toHaveBeenCalledOnce();
    expect(results.filter(result => !result.isError)).toHaveLength(1);
    expect(p.only().charges).toHaveLength(1);
    expect((await start()(args, {_meta})).isError).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([[undefined, 25], [27, 27], [0, 0]])('reports a processor charge of %s as a sandbox total of %s cents', async (charged, total) => {
    const p = await templateProcessor(resource);
    const call = createLanePayments({...credentials, resource, fetchImpl: p.fetchImpl, resolveCaller: guest}).paidTool(tool, () => 'delivered');
    const {_meta} = await call(args, {_meta: {'lane/try': true}});
    const held = p.only();
    if (charged !== undefined) held.chargedTotalCents = charged;
    await p.approve(held.checkoutId);
    const paid = await call(args, {_meta: {..._meta, 'lane/try': true, 'lane/checkoutId': held.checkoutId}});
    expect(paid._meta?.['lane/try']).toEqual({checkout_id: held.checkoutId, order_id: 'ord_' + held.checkoutId, items: ['report'], total_cents: total});
  });

  it('uses the verified buyer from authInfo and never the client ID', async () => {
    const caller = mcpAuthInfo();
    expect(await caller({authInfo: {clientId: 'app', extra: {sub: 'buyer'}}})).toEqual({sub: 'buyer'});
    expect(await caller({http: {authInfo: {clientId: 'app', extra: {sub: 'buyer'}}}})).toEqual({sub: 'buyer'});
    for (const ctx of [undefined, {}, {authInfo: {clientId: 'app'}}, {authInfo: {clientId: 'app', extra: {sub: ''}}}, {authInfo: {extra: {sub: 7}}}]) {
      expect(await caller(ctx)).toBeNull();
    }
  });

  it('blocks sandbox trials on a live server before creating a checkout or running a handler', async () => {
    const p = await templateProcessor(resource);
    const lane = createLanePayments({...credentials, clientSecret: 'mcps_live_bogus', resource, fetchImpl: p.fetchImpl, resolveCaller: guest});
    const run = vi.fn(() => 'bad');
    const ctx = {_meta: {'lane/try': true}};
    expect((await lane.paidTool(tool, run)(args, ctx)).isError).toBe(true);
    expect((await lane.tool(tool, run)(args, ctx)).isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(p.freezes).toHaveLength(0);
    expect((await lane.paidTool(tool, run)(args, {})).isError).toBe(true);
    expect(p.freezes).toHaveLength(0);
  });
});
