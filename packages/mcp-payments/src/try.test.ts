import {createServer} from 'node:http';
import {once} from 'node:events';
import {Client} from '@modelcontextprotocol/client';
import {McpServer, createMcpHandler} from '@modelcontextprotocol/server';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';
import {templateProcessor} from '../fixtures/template-processor.fixture.js';
import {createLanePayments} from './index.js';
import {tryTool} from './try.js';

vi.mock('node:timers/promises', () => ({setTimeout: (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); })}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('sandbox try CLI', () => {
  it('uses a real stateless MCP transport, waits for approval, retries and prints only the link and receipt', async () => {
    vi.stubEnv('LANE_CLIENT_ID', 'mcpc_local');
    vi.stubEnv('LANE_CLIENT_SECRET', 'mcps_test_do_not_print');
    vi.stubEnv('MCP_TOKEN', 'local_auth_only');
    const resource = new URL('https://merchant.example/mcp');
    const p = await templateProcessor(resource);
    const run = vi.fn(() => 'private delivery');
    const calls: unknown[] = [];
    const handler = createMcpHandler(() => {
      const server = new McpServer({name: 'local', version: '1'});
      const lane = createLanePayments({resource, fetchImpl: p.fetchImpl, resolveCaller: (_, lane) => lane.guestCaller()});
      const report = lane.paidTool({name: 'report', price: 25}, run);
      server.registerTool('report', {inputSchema: {item: z.string()}}, (args, ctx) => {
        calls.push({args, meta: ctx.mcpReq._meta});
        return report(args, ctx);
      });
      return server;
    });
    const server = createServer(async (req, res) => {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      const response = await handler.fetch(new Request('http://127.0.0.1/mcp', {
        headers: new Headers(req.headers as Record<string, string>),
        method: req.method,
        ...(body.length ? {body: Buffer.concat(body)} : {}),
      }));
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.writeHead(response.status);
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const {port} = server.address() as {port: number};
    const log = vi.fn();
    const network = globalThis.fetch;
    const page = vi.fn(async () => Response.json({data: {merchantReady: true}}));
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      return url.hostname === '127.0.0.1' ? network(input, init) : page();
    });
    try {
      const result = tryTool(['report', '--args', '{"item":"private input"}', '--url', 'http://127.0.0.1:' + port + '/mcp', '--token-env', 'MCP_TOKEN'], log);
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\//)), {timeout: 1500});
      expect(run).not.toHaveBeenCalled();
      const id = p.only().checkoutId;
      await p.approve(id);
      await result;
      expect(p.only().charges).toHaveLength(1);
      expect(page).toHaveBeenCalledOnce();
      expect(log.mock.calls.slice(-2)[0]).toEqual(['report: $0.25 USD, sandbox test payment']);
      expect(run).toHaveBeenCalledOnce();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({args: {item: 'private input'}, meta: {'lane/checkoutId': id, 'lane/guestRef': expect.any(String)}});
      expect(log).toHaveBeenLastCalledWith(JSON.stringify({checkout_id: id, order_id: p.only().closed!.orderId}));
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|mcps_test|local_auth_only|guestRef/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 10_000);

  it('refuses untrusted approval origins before displaying a link or retrying', async () => {
    vi.stubEnv('LANE_CLIENT_ID', 'mcpc_local');
    vi.stubEnv('LANE_CLIENT_SECRET', 'mcps_test_local');
    const log = vi.fn();
    const connect = vi.spyOn(Client.prototype, 'connect').mockResolvedValue();
    const invoke = vi.spyOn(Client.prototype, 'callTool');
    for (const approval_url of [
      'https://evil.example/collect', 'https://checkout.getonlane.com.example/ap2',
      'https://user@checkout.getonlane.com/ap2', 'http://checkout.getonlane.com/ap2', 'https://checkout.getonlane.com:8443/ap2',
    ]) {
      invoke.mockResolvedValueOnce({content: [], _meta: {'lane/try': {checkout_id: 'chk_local', approval_url}}});
      await expect(tryTool(['report'], log)).rejects.toThrow(/trusted Lane approval link/);
    }
    expect(connect).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({timeout: 15_000}));
    expect(log).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  const approval_url = 'https://checkout.getonlane.com/ap2?checkout_url=https%3A%2F%2Fpay.getonlane.com%2Fcheckouts%2Fchk_local.mac';
  const waiting = {content: [], _meta: {'lane/try': {checkout_id: 'chk_local', approval_url}}};

  const answer = (body: unknown) => ({json: async () => body}) as Response;

  function fakeCheckout() {
    vi.useFakeTimers();
    vi.stubEnv('LANE_CLIENT_ID', 'mcpc_local');
    vi.stubEnv('LANE_CLIENT_SECRET', 'mcps_test_local');
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue();
    return {invoke: vi.spyOn(Client.prototype, 'callTool').mockResolvedValue(waiting), page: vi.spyOn(globalThis, 'fetch')};
  }

  it('stops with the reason when the checkout page keeps refusing cards for this merchant', async () => {
    const {page} = fakeCheckout();
    page.mockImplementation(async () => answer({data: {merchantReady: false, sandboxPending: true}}));
    const started = Date.now();
    const result = expect(tryTool(['report'], vi.fn())).rejects.toThrow(/cannot take card payments yet.*Lane Console/);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await result;
    expect(String(page.mock.calls[0]![0])).toBe(approval_url.replace('/ap2?', '/ap2/config?'));
    expect(page.mock.calls[0]![1]).toMatchObject({redirect: 'error'});
    expect(Date.now() - started).toBeLessThanOrEqual(3 * 60_000);
  });

  it('does not stop early when the clock jumps between two checks', async () => {
    const {page, invoke} = fakeCheckout();
    page.mockImplementation(async () => answer({data: {merchantReady: false}}));
    const done = vi.fn();
    const result = tryTool(['report'], vi.fn()).then(done);
    await vi.advanceTimersByTimeAsync(5000);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await vi.advanceTimersByTimeAsync(5000);
    invoke.mockResolvedValue({content: [], _meta: {'lane/try': {checkout_id: 'chk_local', order_id: 'ord_chk_local'}}});
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(done).toHaveBeenCalledOnce();
  });

  it('keeps waiting while the merchant becomes ready or the readiness check is unreadable', async () => {
    for (const later of [
      async () => answer({data: {merchantReady: true}}),
      async () => answer(null),
      async () => { throw new Error('offline'); },
    ]) {
      const {page, invoke} = fakeCheckout();
      page.mockImplementationOnce(async () => answer({data: {merchantReady: false}})).mockImplementation(later);
      const log = vi.fn();
      const result = tryTool(['report'], log);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      invoke.mockResolvedValue({content: [], _meta: {'lane/try': {checkout_id: 'chk_local', order_id: 'ord_chk_local', items: ['Guide\u001b[2J'], total_cents: 500}}});
      await vi.advanceTimersByTimeAsync(3000);
      await result;
      expect(log.mock.calls.slice(-2)).toEqual([['Guide [2J: $5.00 USD, sandbox test payment'], [JSON.stringify({checkout_id: 'chk_local', order_id: 'ord_chk_local'})]]);
      vi.restoreAllMocks();
    }
  });

  it('prints the receipt of a server whose SDK reports no item or total', async () => {
    const {page, invoke} = fakeCheckout();
    page.mockImplementation(async () => answer({data: {merchantReady: true}}));
    const log = vi.fn();
    const result = tryTool(['report'], log);
    await vi.advanceTimersByTimeAsync(1);
    invoke.mockResolvedValue({content: [], _meta: {'lane/try': {checkout_id: 'chk_local', order_id: 'ord_chk_local'}}});
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(log.mock.calls.slice(-2)).toEqual([['Sandbox receipt'], [JSON.stringify({checkout_id: 'chk_local', order_id: 'ord_chk_local'})]]);
  });

  it('rejects live or missing credentials, non-local URLs, malformed arguments and Lane credentials as bearer tokens', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    vi.stubEnv('LANE_CLIENT_ID', 'mcpc_local');
    for (const secret of [undefined, 'mcps_live_local']) {
      vi.stubEnv('LANE_CLIENT_SECRET', secret);
      await expect(tryTool(['report'])).rejects.toThrow(/sandbox/);
    }
    vi.stubEnv('LANE_CLIENT_SECRET', 'mcps_test_local');
    for (const url of ['https://localhost.example/mcp', 'http://user@localhost', 'http://127.0.0.1/?token=bad', 'file:///etc']) {
      await expect(tryTool(['report', '--url', url])).rejects.toThrow(/local MCP/);
    }
    for (const args of ['[1]', 'null', '{bad']) await expect(tryTool(['report', '--args', args])).rejects.toThrow(/JSON object/);
    await expect(tryTool(['report', '--token-env', 'LANE_CLIENT_SECRET'])).rejects.toThrow(/bearer token/);
    vi.stubEnv('LANE_ORG_KEY', 'opaque');
    await expect(tryTool(['report', '--token-env', 'LANE_ORG_KEY'])).rejects.toThrow(/bearer token/);
    for (const secret of ['lane_org_sk_test_local', 'lane_sk_live_local', 'obp_local', 'mcps_live_local', 'mcpc_local', 'whsec_local']) {
      vi.stubEnv('MCP_TOKEN', secret);
      await expect(tryTool(['report', '--token-env', 'MCP_TOKEN'])).rejects.toThrow(/bearer token/);
    }
    expect(network).not.toHaveBeenCalled();
  });
});
