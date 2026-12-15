import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {createJobBook} from './jobs.js';
import {INTEGRATION, integrationTools, quoteIntegration} from './tools.js';

const RESOURCE = new URL('https://builds.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;
const SPEC = {system: 'Acme CRM', endpoints: ['contacts', 'deals']};
const JOB = {job_id: 'job_1', ...SPEC};

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_builds',
    clientSecret: 'mcps_test_builds',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  const book = createJobBook();
  const tools = integrationTools(lane, book, (ctx: Ctx) => ctx.caller);
  const startApproved = async () => {
    await tools.start_job(JOB, ALICE);
    await processor.approve(processor.only().checkoutId);
    return body(await tools.start_job(JOB, ALICE));
  };
  const allPass = () => Object.fromEntries(quoteIntegration(SPEC).criteria.map((c) => [c, true]));
  return {processor, book, tools, startApproved, allPass};
}

describe('the quoted-job template', () => {
  it('quotes a job for free, from the spec alone', async () => {
    const {tools, processor} = await setup();
    const answer = body(await tools.quote_integration(SPEC));
    expect(answer).toEqual({quote_cents: 8000, criteria: ['Connects to Acme CRM', 'contacts passes its contract test', 'deals passes its contract test']});
    expect(processor.checkouts.size).toBe(0);
  });

  it('asks the buyer to approve a variable line capped at the quote, and opens no job before approval', async () => {
    const {tools, processor, book} = await setup();
    expect(body(await tools.start_job(JOB, ALICE))).toMatchObject({status: 'payment_required', maximum_total_cents: 8000});
    const line = processor.only().cart.line_items[0]!;
    expect([line.id, line.price.type, line.price.type === 'variable' ? line.price.open?.max_cents_per_charge : null]).toEqual([INTEGRATION.id, 'variable', 8000]);
    expect(book.get('user_alice', 'job_1')).toBeNull();
  });

  it('opens one job after approval and answers it on every retry', async () => {
    const {tools, startApproved} = await setup();
    const opened = await startApproved();
    expect(opened).toEqual({job_id: 'job_1', status: 'in_progress', quote_cents: 8000, criteria: quoteIntegration(SPEC).criteria});
    expect(body(await tools.start_job(JOB, ALICE))).toEqual(opened);
  });

  it('answers revise for a delivery that fails a criterion, and bills nothing', async () => {
    const {tools, book, processor, startApproved, allPass} = await setup();
    await startApproved();
    expect(body(await tools.accept_delivery({job_id: 'job_1'}, ALICE))).toMatchObject({status: 'in_progress'});
    book.deliver('user_alice', 'job_1', {artifact: 'build-1', amountCents: 7000, checks: {...allPass(), 'deals passes its contract test': false}});
    expect(body(await tools.accept_delivery({job_id: 'job_1'}, ALICE))).toEqual({job_id: 'job_1', status: 'revise', failed: ['deals passes its contract test']});
    expect(processor.only()).toMatchObject({state: 'authorized', charges: []});
  });

  it('bills the final amount once and closes with the proof hash of an accepted delivery', async () => {
    const {tools, book, processor, startApproved, allPass} = await setup();
    await startApproved();
    book.deliver('user_alice', 'job_1', {artifact: 'build-2', amountCents: 7000, checks: allPass()});
    const accepted = body(await tools.accept_delivery({job_id: 'job_1'}, ALICE));
    expect(accepted).toMatchObject({job_id: 'job_1', status: 'accepted', amount_cents: 7000});
    expect(body(await tools.accept_delivery({job_id: 'job_1'}, ALICE))).toEqual(accepted);
    const held = processor.only();
    expect(held.charges.map((c) => [c.key, c.lineItemId, c.amountCents])).toEqual([[`${held.checkoutId}:${INTEGRATION.id}:final`, INTEGRATION.id, 7000]]);
    expect(held.closed).toMatchObject({proofHash: computeProofHash('build-2')});
  });

  it('refuses a delivery amount above the quote or below one cent', async () => {
    const {book, startApproved, allPass} = await setup();
    await startApproved();
    expect(() => book.deliver('user_alice', 'job_1', {artifact: 'x', amountCents: 8001, checks: allPass()})).toThrow(RangeError);
    expect(() => book.deliver('user_alice', 'job_1', {artifact: 'x', amountCents: 0, checks: allPass()})).toThrow(RangeError);
    expect(() => book.deliver('user_bob', 'job_1', {artifact: 'x', amountCents: 10, checks: allPass()})).toThrow(/no job/);
  });

  it('cancels and releases a job before or after approval, and refuses after acceptance', async () => {
    const before = await setup();
    await before.tools.start_job(JOB, ALICE);
    expect(body(await before.tools.cancel_job({job_id: 'job_1'}, ALICE))).toMatchObject({status: 'cancelled'});
    expect(before.processor.only().state).toBe('cancelled');

    const after = await setup();
    await after.startApproved();
    expect(body(await after.tools.cancel_job({job_id: 'job_1'}, ALICE))).toMatchObject({status: 'cancelled'});
    expect(after.processor.only()).toMatchObject({state: 'cancelled', charges: []});
    expect(body(await after.tools.accept_delivery({job_id: 'job_1'}, ALICE))).toMatchObject({status: 'cancelled'});

    const done = await setup();
    await done.startApproved();
    done.book.deliver('user_alice', 'job_1', {artifact: 'build-3', amountCents: 5000, checks: done.allPass()});
    await done.tools.accept_delivery({job_id: 'job_1'}, ALICE);
    const late = await done.tools.cancel_job({job_id: 'job_1'}, ALICE);
    expect(late.isError).toBe(true);
    expect(body(late)).toMatchObject({error: 'checkout_closed'});
  });

  it('keeps each job to its caller', async () => {
    const {tools, book, processor, startApproved, allPass} = await setup();
    await startApproved();
    book.deliver('user_alice', 'job_1', {artifact: 'build-4', amountCents: 5000, checks: allPass()});
    const stranger = await tools.accept_delivery({job_id: 'job_1'}, BOB);
    expect(stranger.isError).toBe(true);
    expect(body(stranger)).toEqual({error: 'not_found', job_id: 'job_1'});
    expect((await tools.cancel_job({job_id: 'job_1'}, BOB)).isError).toBe(true);
    expect(processor.only()).toMatchObject({state: 'authorized', charges: []});
  });

  it('starts from readTemplateConfig and resolves the caller through authenticateRequest', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain("from './caller.js'");
    expect(server).toContain('integrationTools(lane, book, callerOf)');
    expect(server).not.toMatch(/localhost/);
  });
});
