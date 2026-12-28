import {describe, expect, it} from 'vitest';
import {createLanePayments, price, type CallerIdentity, type LanePaymentsConfig, type McpToolResult} from '../index.js';
import {templateProcessor} from '../../fixtures/template-processor.fixture.js';
import {SharedCart, mcpCallId, sharedToolOf} from './variable-paid-tool.js';

const HASH = `sha256:${'a'.repeat(64)}`;
const search = sharedToolOf({name: 'search', price: price.metered('$0.02 per query', {unit: 'query', unitPriceCents: 2}), unitsPerCall: 3}, HASH);
const summarize = sharedToolOf({name: 'summarize', price: price.variable('up to $0.50', {maxCentsPerCharge: 50})}, HASH);
const crawl = sharedToolOf({name: 'crawl', price: price.metered('$0.05 per page', {unit: 'page', unitPriceCents: 5}), maxUnitsPerCall: '2.5'}, HASH);
const render = sharedToolOf(
  {
    name: 'render',
    price: price.metered('$0.02 per second', {unit: 'second', unitPriceCents: 2}),
    maxUnitsPerCall: 10,
    callFee: price.metered('$0.10 per call', {unit: 'call', unitPriceCents: 10}),
  },
  HASH,
);

describe('the shared cart of the variable paid tools', () => {
  it('keys the cart by `paid@<variableBudget.name>`, default `paid@shared`, which no fixed paid tool id `<name>:<64 hex>` can equal', () => {
    expect(new SharedCart().quoteId).toBe('paid@shared');
    expect(new SharedCart({name: 'search-pack'}).quoteId).toBe('paid@search-pack');
    expect(new SharedCart().quoteId).not.toMatch(/:[0-9a-f]{64}$/);
    expect(() => new SharedCart({name: 'bad name'})).toThrow(TypeError);
    expect(() => new SharedCart({name: ''})).toThrow(TypeError);
  });

  it('lists one line per tool line, in the order of the line ids, each bound to its tool and contract hash', async () => {
    const cart = new SharedCart();
    cart.add(summarize);
    cart.add(search);
    const terms = await cart.terms();
    expect(terms.lineTools).toEqual([
      {lineItemId: 'tool:search', tool: 'search', contractHash: HASH},
      {lineItemId: 'tool:summarize', tool: 'summarize', contractHash: HASH},
    ]);
    expect(terms.lineItems.map((l) => l.id)).toEqual(['tool:search', 'tool:summarize']);
  });

  it('gives a tool with a call fee a metered `call` line beside its usage line, and counts the fee in its least and most call', async () => {
    expect([...render.lines.keys()]).toEqual(['tool:render', 'tool:render:call']);
    const cart = new SharedCart({maximumTotalCents: 30});
    cart.add(render);
    expect(cart.floorCents()).toBe(10);
    expect((await cart.terms()).lineTools.map((t) => [t.lineItemId, t.tool])).toEqual([
      ['tool:render', 'render'],
      ['tool:render:call', 'render'],
    ]);
    expect(() => new SharedCart({maximumTotalCents: 29}).add(render)).toThrow(/more than variableBudget/);
  });

  it('closes below the least charge of any tool, and at 1 cent when a tool can bill nothing', () => {
    const rated = new SharedCart();
    rated.add(search);
    expect(rated.floorCents()).toBe(6);
    const mixed = new SharedCart();
    mixed.add(search);
    mixed.add(crawl);
    expect(mixed.floorCents()).toBe(1);
  });

  it('takes units per call only on a metered price, no per-call field on a variable price, and a call fee only in the unit `call`', () => {
    const cart = new SharedCart({maximumTotalCents: 40});
    cart.add(search);
    expect(() => cart.add(search)).toThrow(TypeError);
    expect(() => cart.add({...search, name: 'search_again'})).toThrow(/repeats the line item/);
    expect(() => cart.add(summarize)).toThrow(/more than variableBudget/);
    expect(() => sharedToolOf({name: 'x', price: price.metered('per page', {unit: 'page', unitPriceCents: 5})} as never, HASH)).toThrow(TypeError);
    expect(() => sharedToolOf({name: 'x', price: price.variable('per use', {maxCentsPerCharge: 5}), unitsPerCall: 1} as never, HASH)).toThrow(/metered/);
    expect(() => sharedToolOf({name: 'x', price: price.variable('per use', {maxCentsPerCharge: 5}), maxCentsPerCall: 5} as never, HASH)).toThrow(TypeError);
    expect(() =>
      sharedToolOf(
        {name: 'x', price: price.variable('per use', {maxCentsPerCharge: 5}), callFee: price.metered('per page', {unit: 'page', unitPriceCents: 5})},
        HASH,
      ),
    ).toThrow(/unit "call"/);
    expect(() => new SharedCart({maximumTotalCents: 0})).toThrow(TypeError);
  });
});

describe('mcpCallId', () => {
  it('answers the session id and the JSON-RPC request id of an MCP SDK v1 or v2 handler context, and undefined without either one', () => {
    expect(mcpCallId({sessionId: 's1', requestId: 7})).toBe('s1:7');
    expect(mcpCallId({sessionId: 's1', requestId: 0})).toBe('s1:0');
    expect(mcpCallId({sessionId: 's1', requestId: 'r'})).toBe('s1:r');
    expect(mcpCallId({sessionId: 's1', mcpReq: {id: 42}})).toBe('s1:42');
    expect(mcpCallId({sessionId: 's1', mcpReq: {id: 0}})).toBe('s1:0');
    expect(mcpCallId({sessionId: 's1', mcpReq: {id: 'req-9'}})).toBe('s1:req-9');
    expect(mcpCallId({requestId: 'r'})).toBeUndefined();
    expect(mcpCallId({mcpReq: {id: 42}})).toBeUndefined();
    expect(mcpCallId({sessionId: '', requestId: 'r'})).toBeUndefined();
    expect(mcpCallId({sessionId: '   ', requestId: 'r'})).toBeUndefined();
    expect(mcpCallId({sessionId: 's1', requestId: ''})).toBeUndefined();
    expect(mcpCallId({sessionId: 's1', requestId: '   '})).toBeUndefined();
    expect(mcpCallId({sessionId: 's1', requestId: Number.NaN})).toBeUndefined();
    expect(mcpCallId({sessionId: 's1', mcpReq: {id: ''}})).toBeUndefined();
    expect(mcpCallId({sessionId: 's1'})).toBeUndefined();
    expect(mcpCallId(null)).toBeUndefined();
  });
});

type CallExtra = {
  caller: CallerIdentity | null;
  sessionId?: string;
  requestId?: string | number;
  mcpReq?: {id?: string | number};
  callId?: string;
};

const RESOURCE = new URL('https://tools.callid.example/mcp');
const ALICE: CallerIdentity = {sub: 'usr_alice'};
const SEARCH_TOOL = {
  name: 'search',
  description: 'Searches the index.',
  price: price.metered('$0.02 per query', {unit: 'query', unitPriceCents: 2}),
  unitsPerCall: 1,
};

async function setupVariableTool(options: Pick<LanePaymentsConfig<CallExtra>, 'resolveCallId'> = {}) {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<CallExtra>({
    clientId: 'mcpc_callid',
    clientSecret: 'mcps_test_callid',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (extra) => extra.caller,
    ...options,
  });
  let runs = 0;
  const tool = lane.paidTool(SEARCH_TOOL, async (args: {q: string}) => {
    runs++;
    return `results for ${args.q}`;
  });
  const approveOnly = async () => {
    const held = processor.only();
    await processor.approve(held.checkoutId);
    return held;
  };
  return {processor, tool, approveOnly, runs: () => runs};
}

const bodyOf = (r: McpToolResult) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

describe('variable paid tool call id enforcement', () => {
  it('refuses with TypeError naming resolveCallId and zero freeze or billing when neither transport nor resolveCallId supplies a call id', async () => {
    const {processor, tool, runs} = await setupVariableTool();
    for (const extra of [{caller: ALICE, requestId: 1}, {caller: ALICE, mcpReq: {id: 1}}, {caller: ALICE}]) {
      const err = await tool({q: 'lane'}, extra).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect(err).toMatchObject({code: 'invalid_request'});
      const message = (err as Error).message;
      expect(message).toContain('resolveCallId');
      expect(message).not.toMatch(/\b(npx|npm|pnpm|lane-cli|cli)\b/i);
    }
    expect(processor.freezes).toEqual([]);
    expect(processor.checkouts.size).toBe(0);
    expect(runs()).toBe(0);
  });

  it('refuses when resolveCallId returns undefined or blank, and also refuses after approval with zero handler runs or billing', async () => {
    const blank = await setupVariableTool({resolveCallId: (x) => x.callId});
    for (const callId of [undefined, '', '   ']) {
      await expect(blank.tool({q: 'lane'}, {caller: ALICE, ...(callId !== undefined ? {callId} : {})})).rejects.toMatchObject({
        name: 'TypeError',
        code: 'invalid_request',
      });
    }
    expect(blank.processor.freezes).toEqual([]);
    expect(blank.processor.checkouts.size).toBe(0);
    expect(blank.runs()).toBe(0);

    const approved = await setupVariableTool();
    const handoff = await approved.tool({q: 'lane'}, {caller: ALICE, sessionId: 'sess_1', requestId: 1});
    expect(bodyOf(handoff).status).toBe('payment_required');
    const held = await approved.approveOnly();
    await expect(approved.tool({q: 'lane'}, {caller: ALICE, requestId: 2})).rejects.toThrow(/resolveCallId/);
    expect(approved.runs()).toBe(0);
    expect(held.charges).toEqual([]);
  });

  it('still returns caller_unauthenticated before checking the call id when there is no caller', async () => {
    const {processor, tool, runs} = await setupVariableTool();
    const refused = await tool({q: 'lane'}, {caller: null});
    expect(refused.isError).toBe(true);
    expect(bodyOf(refused)).toMatchObject({error: 'caller_unauthenticated'});
    expect(processor.freezes).toEqual([]);
    expect(processor.checkouts.size).toBe(0);
    expect(runs()).toBe(0);
  });

  it('bills a retry with the same call id once across MCP SDK v1, MCP SDK v2 and custom resolveCallId', async () => {
    const v1 = await setupVariableTool();
    await v1.tool({q: 'x'}, {caller: ALICE, sessionId: 'sess_v1', requestId: 1});
    const heldV1 = await v1.approveOnly();
    await v1.tool({q: 'x'}, {caller: ALICE, sessionId: 'sess_v1', requestId: 2});
    await v1.tool({q: 'x'}, {caller: ALICE, sessionId: 'sess_v1', requestId: 2});
    expect(heldV1.charges.map((c) => c.amountCents)).toEqual([2]);

    const v2 = await setupVariableTool();
    await v2.tool({q: 'x'}, {caller: ALICE, sessionId: 'sess_v2', mcpReq: {id: 1}});
    const heldV2 = await v2.approveOnly();
    await v2.tool({q: 'x'}, {caller: ALICE, sessionId: 'sess_v2', mcpReq: {id: 2}});
    await v2.tool({q: 'x'}, {caller: ALICE, sessionId: 'sess_v2', mcpReq: {id: 2}});
    expect(heldV2.charges.map((c) => c.amountCents)).toEqual([2]);

    const custom = await setupVariableTool({resolveCallId: (x) => x.callId});
    await custom.tool({q: 'x'}, {caller: ALICE, callId: 'call-0'});
    const heldCustom = await custom.approveOnly();
    await custom.tool({q: 'x'}, {caller: ALICE, callId: 'call-1'});
    await custom.tool({q: 'x'}, {caller: ALICE, callId: 'call-1'});
    expect(heldCustom.charges.map((c) => c.amountCents)).toEqual([2]);
  });

  it('bills two distinct calls with equal arguments and distinct call ids twice', async () => {
    const transport = await setupVariableTool();
    await transport.tool({q: 'same'}, {caller: ALICE, sessionId: 'sess_1', requestId: 1});
    const heldTransport = await transport.approveOnly();
    await transport.tool({q: 'same'}, {caller: ALICE, sessionId: 'sess_1', requestId: 2});
    await transport.tool({q: 'same'}, {caller: ALICE, sessionId: 'sess_1', requestId: 3});
    expect(heldTransport.charges.map((c) => c.amountCents)).toEqual([2, 2]);

    const custom = await setupVariableTool({resolveCallId: (x) => x.callId});
    await custom.tool({q: 'same'}, {caller: ALICE, callId: 'call-0'});
    const heldCustom = await custom.approveOnly();
    await custom.tool({q: 'same'}, {caller: ALICE, callId: 'call-1'});
    await custom.tool({q: 'same'}, {caller: ALICE, callId: 'call-2'});
    expect(heldCustom.charges.map((c) => c.amountCents)).toEqual([2, 2]);
  });
});
