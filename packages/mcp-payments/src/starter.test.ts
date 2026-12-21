import {once} from 'node:events';
import {afterEach, expect, it, vi} from 'vitest';
import {templateProcessor} from '../fixtures/template-processor.fixture.js';
import {tryTool} from './try.js';
import {scan} from './doctor-scan.js';
import {fileURLToPath} from 'node:url';

const recipe = '../starter/sandbox-starter.mjs';
afterEach(() => { vi.unstubAllEnvs(); });

it('never starts the example with missing or live credentials', async () => {
  const {startSandbox} = await import(recipe);
  vi.stubEnv('LANE_CLIENT_ID', 'mcpc_local');
  for (const value of [undefined, 'mcps_live_invalid']) {
    vi.stubEnv('LANE_CLIENT_SECRET', value);
    expect(() => startSandbox()).toThrow('requires sandbox credentials');
  }
});

it('runs the packaged starter from discovery through guest approval to a single receipt', async () => {
  const {startSandbox} = await import(recipe);
  const tool = scan(fileURLToPath(new URL('../starter/', import.meta.url))).tools.find(t => t.name === 'sample_guide');
  expect(tool).toMatchObject({gate: 'paidTool', line: {kind: 'fixed', cents: 500}});
  vi.stubEnv('LANE_CLIENT_ID', 'mcpc_local');
  vi.stubEnv('LANE_CLIENT_SECRET', 'mcps_test_local');
  let processor: Awaited<ReturnType<typeof templateProcessor>>;
  const route: typeof fetch = (input, init) => processor.fetchImpl(input, init);
  const server = startSandbox(0, route);
  try {
    await once(server, 'listening');
    const resource = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
    processor = await templateProcessor(resource);
    const log = vi.fn();
    const result = tryTool(['sample_guide', '--url', resource.href], log);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\//)), {timeout: 2000});
    const id = processor.only().checkoutId;
    expect(processor.only().charges).toHaveLength(0);
    await processor.approve(id);
    await result;
    expect(processor.only().charges).toHaveLength(1);
    expect(log).toHaveBeenLastCalledWith(JSON.stringify({checkout_id: id, order_id: processor.only().closed!.orderId}));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 10000);
