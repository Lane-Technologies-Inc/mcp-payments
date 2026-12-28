import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {createDesignBook} from './designs.js';
import {REVISION_CENTS, quoteLogo, renderConcepts} from './studio.js';
import {LOGO_DESIGN, designTools} from './tools.js';

const RESOURCE = new URL('https://studio.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;
const BRIEF = {business_name: 'Juniper Tea', style: 'minimal' as const, deliverables: ['logo', 'palette'] as ('logo' | 'palette')[]};
const LONG = {...BRIEF, business_name: 'The Juniper and Sage Tea Company'};

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_studio',
    clientSecret: 'mcps_test_studio',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  const book = createDesignBook();
  const tools = designTools(lane, book, (ctx: Ctx) => ctx.caller);
  const startApproved = async (brief = BRIEF, design_id = 'd1') => {
    await tools.start_design({design_id, ...brief}, ALICE);
    await processor.approve([...processor.checkouts.values()].at(-1)!.checkoutId);
    return body(await tools.start_design({design_id, ...brief}, ALICE));
  };
  return {processor, book, tools, startApproved};
}

describe('the logo-design template', () => {
  it('quotes a brief for free: the price, the acceptance criteria and two included revision rounds', async () => {
    const {processor, tools} = await setup();
    const quote = body(await tools.quote_logo(BRIEF));
    expect(quote).toEqual({quote_cents: quoteLogo(BRIEF).quoteCents, criteria: quoteLogo(BRIEF).criteria, revisions_included: 2, turnaround: 'immediate'});
    expect(quote.criteria).toEqual(['3 distinct logo concepts', 'Each concept is a valid SVG that shows the full business name', 'A brand palette of 3 colors with hex codes']);
    expect(processor.checkouts.size).toBe(0);
  });

  it('asks the buyer to approve a variable line capped at the quote, and opens no design before approval', async () => {
    const {processor, book, tools} = await setup();
    const {quoteCents} = quoteLogo(BRIEF);
    expect(body(await tools.start_design({design_id: 'd1', ...BRIEF}, ALICE))).toMatchObject({status: 'payment_required', maximum_total_cents: quoteCents});
    const line = processor.only().cart.line_items[0]!;
    expect([line.id, line.price.type, line.price.type === 'variable' ? line.price.open?.max_cents_per_charge : null]).toEqual([LOGO_DESIGN.id, 'variable', quoteCents]);
    expect(book.get('user_alice', 'd1')).toBeNull();
  });

  it('delivers three SVG concepts, bills less than the quote without a revision, and closes with the proof hash of the concepts', async () => {
    const {processor, tools, startApproved} = await setup();
    expect(await startApproved()).toMatchObject({design_id: 'd1', status: 'in_progress'});
    const delivered = body(await tools.deliver_concepts({design_id: 'd1'}, ALICE));
    expect(delivered).toMatchObject({status: 'delivered', round: 1, failed: []});
    const concepts = delivered.concepts as {svg: string}[];
    expect(concepts).toHaveLength(3);
    for (const c of concepts) expect(c.svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[\s\S]*Juniper Tea[\s\S]*<\/svg>$/);

    const accepted = body(await tools.accept_delivery({design_id: 'd1'}, ALICE));
    const {quoteCents} = quoteLogo(BRIEF);
    expect(accepted).toMatchObject({status: 'accepted', amount_cents: quoteCents - 2 * REVISION_CENTS});
    expect(body(await tools.accept_delivery({design_id: 'd1'}, ALICE))).toEqual(accepted);
    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents])).toEqual([[LOGO_DESIGN.id, quoteCents - 2 * REVISION_CENTS]]);
    expect(held.closed?.proofHash).toBe(await computeProofHash(renderConcepts(BRIEF, 1).package));
  });

  it('answers revise for a name that does not fit the mark, then bills one revision round for the stacked layout', async () => {
    const {processor, tools, startApproved} = await setup();
    await startApproved(LONG);
    expect(body(await tools.deliver_concepts({design_id: 'd1'}, ALICE))).toMatchObject({round: 1, failed: ['Each concept is a valid SVG that shows the full business name']});
    const revise = body(await tools.accept_delivery({design_id: 'd1'}, ALICE));
    expect(revise).toEqual({design_id: 'd1', status: 'revise', failed: ['Each concept is a valid SVG that shows the full business name'], revisions_left: 2});
    expect(processor.only().charges).toEqual([]);

    expect(body(await tools.deliver_concepts({design_id: 'd1'}, ALICE))).toMatchObject({round: 2, failed: []});
    const {quoteCents} = quoteLogo(LONG);
    expect(body(await tools.accept_delivery({design_id: 'd1'}, ALICE))).toMatchObject({status: 'accepted', amount_cents: quoteCents - REVISION_CENTS});
  });

  it('refuses a delivery beyond the included revision rounds', () => {
    const book = createDesignBook();
    book.open({designId: 'd1', sub: 'user_alice', checkoutId: 'chk_1', brief: LONG, quoteCents: 9000, criteria: ['x']});
    for (const round of [1, 2, 3]) book.deliver('user_alice', 'd1', {round, artifact: {concepts: []}, amountCents: 100, checks: {x: false}});
    expect(() => book.deliver('user_alice', 'd1', {round: 4, artifact: {concepts: []}, amountCents: 100, checks: {x: true}})).toThrow(/no revision rounds left/);
    expect(() => book.deliver('user_alice', 'd1', {round: 1, artifact: {concepts: []}, amountCents: 9001, checks: {x: true}})).toThrow(RangeError);
  });

  it('cancels and releases a design before or after approval, and refuses after acceptance', async () => {
    const before = await setup();
    await before.tools.start_design({design_id: 'd1', ...BRIEF}, ALICE);
    expect(body(await before.tools.cancel_design({design_id: 'd1'}, ALICE))).toMatchObject({status: 'cancelled'});
    expect(before.processor.only().state).toBe('cancelled');

    const after = await setup();
    await after.startApproved();
    expect(body(await after.tools.cancel_design({design_id: 'd1'}, ALICE))).toMatchObject({status: 'cancelled'});
    expect(after.processor.only()).toMatchObject({state: 'cancelled', charges: []});

    const done = await setup();
    await done.startApproved();
    await done.tools.deliver_concepts({design_id: 'd1'}, ALICE);
    await done.tools.accept_delivery({design_id: 'd1'}, ALICE);
    const late = await done.tools.cancel_design({design_id: 'd1'}, ALICE);
    expect(late.isError).toBe(true);
    expect(body(late)).toMatchObject({error: 'checkout_closed'});
  });

  it('keeps each design to its caller', async () => {
    const {tools, processor, startApproved} = await setup();
    await startApproved();
    for (const tool of [tools.deliver_concepts, tools.accept_delivery, tools.cancel_design]) {
      const stranger = await tool({design_id: 'd1'}, BOB);
      expect(stranger.isError).toBe(true);
    }
    expect(processor.only()).toMatchObject({state: 'authorized', charges: []});
  });

  it('starts from readTemplateConfig and serves demo sessions', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain('callerResolver(requestAuthenticator(config))');
    expect(server).toContain('designTools(lane, book, callerOf)');
    expect(server).toContain('server.use(demoSessions())');
    expect(server).not.toContain('console.');
    expect(server).not.toMatch(/localhost/);
  });
});
