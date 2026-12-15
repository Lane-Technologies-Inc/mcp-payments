import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {RESEARCH_BUDGET, researchTools, type Research, type SearchHit} from './tools.js';

const RESOURCE = new URL('https://research.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;

const HITS: SearchHit[] = [
  {title: 'Pricing', url: 'https://a.example.com/pricing'},
  {title: 'Docs', url: 'https://b.example.com/docs'},
  {title: 'Blog', url: 'https://c.example.com/blog'},
];

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_research',
    clientSecret: 'mcps_test_research',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
    variableBudget: RESEARCH_BUDGET,
  });
  const calls: string[] = [];
  const research: Research = {
    search: async (query) => {
      calls.push(`search:${query}`);
      return query === 'nothing' ? [] : HITS;
    },
    extract: async (url): Promise<Record<string, string>> => {
      calls.push(`extract:${url}`);
      return url.endsWith('/empty') ? {} : {price: '$49', plan: 'Team'};
    },
  };
  const tools = researchTools(lane, research, (ctx: Ctx) => ctx.caller);
  const approveAll = async () => {
    for (const held of processor.checkouts.values()) if (held.state === 'awaiting_approval') await processor.approve(held.checkoutId);
  };
  return {processor, tools, calls, approveAll};
}

describe('the metered-session template', () => {
  it('asks for one budget for every metered and variable tool before any tool runs', async () => {
    const {processor, tools, calls} = await setup();
    const handoff = body(await tools.search({query: 'crm pricing'}, ALICE));
    expect(handoff).toMatchObject({status: 'payment_required', maximum_total_cents: RESEARCH_BUDGET.maximumTotalCents});
    expect(processor.only().quoteId).toBe(`paid@${RESEARCH_BUDGET.name}`);
    expect(processor.only().cart.line_items.map((l) => l.id)).toEqual(['page-extract', 'search-result', 'search-result:call']);
    expect(calls).toEqual([]);
  });

  it('bills the results and the query fee of a search, each charge with the proof hash of the hits', async () => {
    const {processor, tools, approveAll} = await setup();
    await tools.search({query: 'crm pricing'}, ALICE);
    await approveAll();
    expect(body(await tools.search({query: 'crm pricing'}, ALICE))).toEqual({query: 'crm pricing', hits: HITS});
    const proofHash = computeProofHash({query: 'crm pricing', hits: HITS});
    expect(processor.only().charges.map((c) => [c.lineItemId, c.units, c.amountCents, c.proofHash, c.toolName])).toEqual([
      ['search-result:call', '1', 2, proofHash, 'search'],
      ['search-result', '3', 3, proofHash, 'search'],
    ]);
  });

  it('bills only the query fee for a search with no results', async () => {
    const {processor, tools, approveAll} = await setup();
    await tools.search({query: 'nothing'}, ALICE);
    await approveAll();
    expect(body(await tools.search({query: 'nothing'}, ALICE))).toEqual({query: 'nothing', hits: []});
    expect(processor.only().charges.map((c) => [c.lineItemId, c.amountCents])).toEqual([['search-result:call', 2]]);
  });

  it('bills an extraction in cents on the same checkout, and bills nothing for a page with no fields', async () => {
    const {processor, tools, approveAll} = await setup();
    await tools.extract({url: 'https://a.example.com/pricing'}, ALICE);
    await approveAll();
    await tools.extract({url: 'https://a.example.com/pricing'}, ALICE);
    await tools.extract({url: 'https://a.example.com/empty'}, ALICE);
    await tools.search({query: 'crm pricing'}, ALICE);
    const fields = {price: '$49', plan: 'Team'};
    expect(processor.only().charges.map((c) => [c.lineItemId, c.amountCents, c.proofHash])).toEqual([
      ['page-extract', 10, computeProofHash({url: 'https://a.example.com/pricing', fields})],
      ['search-result:call', 2, computeProofHash({query: 'crm pricing', hits: HITS})],
      ['search-result', 3, computeProofHash({query: 'crm pricing', hits: HITS})],
    ]);
  });

  it('closes the budget on finish_task, and the next call asks for a new approval', async () => {
    const {processor, tools, approveAll} = await setup();
    await tools.search({query: 'crm pricing'}, ALICE);
    await approveAll();
    await tools.search({query: 'crm pricing'}, ALICE);
    const first = processor.only();

    expect(body(await tools.finish_task({}, ALICE))).toMatchObject({checkout_id: first.checkoutId});
    expect(first.state).toBe('closed');
    const again = body(await tools.search({query: 'crm pricing'}, ALICE));
    expect(again).toMatchObject({status: 'payment_required'});
    expect(again.checkout_id).not.toBe(first.checkoutId);
  });

  it('refuses finish_task without an open budget or without a caller', async () => {
    const {tools} = await setup();
    const none = await tools.finish_task({}, ALICE);
    expect(none.isError).toBe(true);
    expect(body(none)).toMatchObject({error: 'checkout_not_approved'});
    const anonymous = await tools.finish_task({}, {caller: null});
    expect(anonymous.isError).toBe(true);
    expect(body(anonymous)).toMatchObject({error: 'caller_unauthenticated'});
  });

  it('starts from readTemplateConfig with the shared budget and resolves the caller through authenticateRequest', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain("from './caller.js'");
    expect(server).toContain('variableBudget: RESEARCH_BUDGET');
    expect(server).toContain('researchTools(lane, research, callerOf)');
    expect(server).not.toMatch(/localhost/);
  });
});
