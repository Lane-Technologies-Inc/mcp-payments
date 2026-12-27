import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {draftNda} from './nda.js';
import {NDA, NDA_PRICE_CENTS, draftNdaTool, ndaTools} from './tools.js';

const RESOURCE = new URL('https://contracts.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;
const TERMS = {party_a: 'Northwind Robotics, Inc.', party_b: 'Bluefin Analytics LLC', term_months: 24, governing_law: 'delaware' as const};

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_contracts',
    clientSecret: 'mcps_test_contracts',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  return {processor, tools: ndaTools(lane)};
}

describe('the nda-draft template', () => {
  it('lists its contract templates for free and opens no checkout', async () => {
    const {processor, tools} = await setup();
    const listed = body(await tools.list_templates());
    expect(listed.templates).toEqual([expect.objectContaining({id: 'mutual-nda', tool: 'draft_nda', price_cents: NDA_PRICE_CENTS})]);
    expect(processor.checkouts.size).toBe(0);
  });

  it('answers payment_required for $15.00 and drafts nothing before approval', async () => {
    const {processor, tools} = await setup();
    expect(body(await tools.draft_nda(TERMS, ALICE))).toMatchObject({status: 'payment_required', maximum_total_cents: NDA_PRICE_CENTS});
    expect(processor.only().cart.line_items.map((l) => [l.id, l.price.type, l.price.expectedCents])).toEqual([[NDA.id, 'fixed', NDA_PRICE_CENTS]]);
    expect(processor.only().charges).toEqual([]);
  });

  it('drafts the NDA after approval, bills $15.00 once and closes with the proof hash of the draft', async () => {
    const {processor, tools} = await setup();
    await tools.draft_nda(TERMS, ALICE);
    await processor.approve(processor.only().checkoutId);
    const result = await tools.draft_nda(TERMS, ALICE);
    const draft = body(result);
    expect(draft).toEqual(draftNda(TERMS));
    expect(draft).toMatchObject({parties: [TERMS.party_a, TERMS.party_b], term_months: 24, governing_law: 'the State of Delaware'});
    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents])).toEqual([[NDA.id, NDA_PRICE_CENTS]]);
    expect(held.closed?.proofHash).toBe(await computeProofHash({content: result.content, structuredContent: (result.structuredContent ?? null) as never}));
  });

  it('writes a complete, deterministic agreement from the terms alone', () => {
    const draft = draftNda(TERMS);
    expect(draftNda(TERMS)).toEqual(draft);
    expect(draft.document_id).toMatch(/^nda_[0-9a-f]{16}$/);
    for (const part of ['Northwind Robotics, Inc. ("Party A")', 'Bluefin Analytics LLC ("Party B")', 'continues for 2 years', 'The laws of the State of Delaware govern', '9. Governing Law']) {
      expect(draft.text).toContain(part);
    }
    expect(draftNda({...TERMS, term_months: 18, governing_law: 'england_wales'}).text).toContain('continues for 18 months');
    expect(draft.word_count).toBeGreaterThan(400);
  });

  it('accepts only a supported governing law and a term of 1 to 60 months', () => {
    expect(draftNdaTool.schema.safeParse(TERMS).success).toBe(true);
    expect(draftNdaTool.schema.safeParse({...TERMS, governing_law: 'mars'}).success).toBe(false);
    expect(draftNdaTool.schema.safeParse({...TERMS, term_months: 61}).success).toBe(false);
    expect(draftNdaTool.schema.safeParse({...TERMS, party_a: '  '}).success).toBe(false);
  });

  it('starts from readTemplateConfig, resolves the caller through callerResolver and serves demo sessions', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain('callerResolver(requestAuthenticator(config))');
    expect(server).toContain('server.use(demoSessions())');
    expect(server).toContain('registerDraftNda(server, tools.draft_nda)');
    expect(server).toContain('{host: HOST}');
    expect(server).not.toContain('console.');
    expect(server).not.toMatch(/localhost/);
  });
});
