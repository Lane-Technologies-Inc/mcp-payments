import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {auditSite, DEMO_SITES} from './audit.js';
import {createAuditQueue} from './jobs.js';
import {AUDIT, AUDIT_PRICE_CENTS, auditTools, settleAudit} from './tools.js';

const RESOURCE = new URL('https://audits.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;
const SITE = 'https://harborview-bakery.example/';
const POLLS = 3;

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_audit',
    clientSecret: 'mcps_test_audit',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  const jobs = createAuditQueue(auditSite, POLLS);
  const tools = auditTools(lane, jobs, (ctx: Ctx) => ctx.caller);
  const start = async (url = SITE, ctx: Ctx = ALICE) => tools.start_audit({url}, ctx);
  const startApproved = async (url = SITE) => {
    await start(url);
    await processor.approve([...processor.checkouts.values()].at(-1)!.checkoutId);
    return body(await start(url));
  };
  const poll = async (jobId: unknown, ctx: Ctx = ALICE) => body(await tools.get_audit({job_id: String(jobId)}, ctx));
  return {processor, lane, jobs, tools, start, startApproved, poll};
}

describe('the accessibility-audit template', () => {
  it('answers payment_required for $25.00 and queues no job before approval', async () => {
    const {processor, jobs, start} = await setup();
    expect(body(await start())).toMatchObject({status: 'payment_required', checkout_id: processor.only().checkoutId, maximum_total_cents: AUDIT_PRICE_CENTS});
    expect(processor.only().cart.line_items.map((l) => [l.id, l.price.type, l.price.expectedCents])).toEqual([[AUDIT.id, 'fixed', AUDIT_PRICE_CENTS]]);
    expect(jobs.size()).toBe(0);
  });

  it('queues one job for the approved checkout, holds the money, and answers the same job on every retry', async () => {
    const {processor, jobs, start, startApproved} = await setup();
    const first = await startApproved();
    expect(first).toMatchObject({status: 'running', url: SITE, progress: {polls: 0, of: POLLS}, job_id: expect.stringMatching(/^job_/)});
    expect(body(await start())).toEqual(first);
    expect(jobs.size()).toBe(1);
    expect(processor.only()).toMatchObject({state: 'authorized', charges: []});
  });

  it(`runs for ${POLLS} polls for free, then bills once and closes with the proof hash of the report`, async () => {
    const {processor, startApproved, poll} = await setup();
    const {job_id} = await startApproved();
    for (let n = 1; n < POLLS; n++) expect(await poll(job_id)).toMatchObject({status: 'running', progress: {polls: n, of: POLLS}});
    expect(processor.only().charges).toEqual([]);

    const done = await poll(job_id);
    const audited = auditSite(SITE);
    if (!audited.ok) throw new Error(audited.error);
    expect(done).toMatchObject({status: 'delivered', report: audited.report});
    expect(await poll(job_id)).toEqual(done);
    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents, c.actor])).toEqual([[AUDIT.id, AUDIT_PRICE_CENTS, 'user_alice']]);
    expect(held.closed).toEqual({orderId: `ord_${held.checkoutId}`, proofHash: await computeProofHash(audited.report), actor: 'user_alice'});
  });

  it('finds real accessibility issues in the built-in pages, each with its WCAG criterion', () => {
    const result = auditSite('https://harborview-bakery.example/menu');
    if (!result.ok) throw new Error(result.error);
    const rules = new Set(result.report.issues.map((i) => i.rule));
    for (const rule of ['html-has-lang', 'image-alt', 'link-name', 'heading-order', 'label']) expect(rules.has(rule)).toBe(true);
    expect(result.report.issues.every((i) => /^\d\.\d\.\d+$/.test(i.wcag))).toBe(true);
    expect(result.report.pages_scanned).toBe(Object.keys(DEMO_SITES['harborview-bakery.example']!).length);
    expect(result.report.score).toBeLessThan(100);
    const clean = auditSite('https://cedar-dental.example');
    expect(clean.ok && clean.report.issues).toEqual([]);
    expect(clean.ok && clean.report.score).toBe(100);
  });

  it('cancels the checkout of a site it cannot crawl, so the hold is released and nothing is billed', async () => {
    const {processor, startApproved, poll} = await setup();
    const {job_id} = await startApproved('https://unknown-site.example/');
    for (let n = 1; n < POLLS; n++) await poll(job_id);
    expect(await poll(job_id)).toMatchObject({status: 'released', error: expect.stringContaining('unknown-site.example')});
    expect(processor.only()).toMatchObject({state: 'cancelled', charges: [], cancelled: {reason: 'audit_failed', actor: 'user_alice'}});
  });

  it('answers not_found to another caller and to no caller, and advances nothing for them', async () => {
    const {processor, startApproved, poll} = await setup();
    const {job_id} = await startApproved();
    for (const ctx of [BOB, {caller: null}]) expect(await poll(job_id, ctx)).toEqual({error: 'not_found', job_id});
    expect(await poll(job_id)).toMatchObject({progress: {polls: 1}});
    expect(processor.only()).toMatchObject({state: 'authorized', charges: []});
  });

  it('lets a background worker settle the job as the merchant with lane.asMerchant()', async () => {
    const {processor, lane, jobs, startApproved} = await setup();
    const {job_id} = await startApproved();
    for (let n = 0; n < POLLS; n++) jobs.poll(String(job_id));
    expect(body(await settleAudit(lane.asMerchant(), jobs, jobs.get(String(job_id))!))).toMatchObject({status: 'delivered'});
    expect(processor.only().charges.map((c) => c.actor)).toEqual(['merchant']);
  });

  it('sells a new audit of the same site after the last one is delivered', async () => {
    const {processor, start, startApproved, poll} = await setup();
    const {job_id} = await startApproved();
    for (let n = 0; n < POLLS; n++) await poll(job_id);
    expect(body(await start())).toMatchObject({status: 'payment_required'});
    expect(processor.checkouts.size).toBe(2);
  });

  it('starts from readTemplateConfig and serves demo sessions', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain('callerResolver(requestAuthenticator(config))');
    expect(server).toContain('createAuditQueue(auditSite)');
    expect(server).toContain('server.use(demoSessions())');
    expect(server).not.toContain('console.');
    expect(server).not.toMatch(/localhost/);
  });
});
