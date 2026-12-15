import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {createAuditQueue} from './jobs.js';
import {AUDIT, AUDIT_PRICE_CENTS, auditTools, settleAudit} from './tools.js';

const RESOURCE = new URL('https://audits.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;

function deferred() {
  let resolve!: (report: string) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_audit',
    clientSecret: 'mcps_test_audit',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  const runs = new Map<string, ReturnType<typeof deferred>>();
  const jobs = createAuditQueue((url) => {
    const run = deferred();
    runs.set(url, run);
    return run.promise;
  });
  const tools = auditTools(lane, jobs, (ctx: Ctx) => ctx.caller);
  const start = async (ctx: Ctx = ALICE) => tools.start_audit({url: 'https://shop.example.com/', audit_id: 'audit_1'}, ctx);
  const startApproved = async () => {
    await start();
    await processor.approve(processor.only().checkoutId);
    return body(await start());
  };
  return {processor, lane, jobs, runs, tools, start, startApproved};
}

describe('the async-job template', () => {
  it('answers payment_required for an unapproved audit and queues no job', async () => {
    const {processor, runs, start} = await setup();
    const handoff = body(await start());
    expect(handoff).toMatchObject({status: 'payment_required', checkout_id: processor.only().checkoutId, maximum_total_cents: AUDIT_PRICE_CENTS});
    expect(processor.only().cart.line_items.map((l) => [l.id, l.price.type, l.price.expectedCents])).toEqual([[AUDIT.id, 'fixed', AUDIT_PRICE_CENTS]]);
    expect(runs.size).toBe(0);
  });

  it('queues one job for the approved checkout, holds the money, and answers the same job on every retry', async () => {
    const {processor, runs, start, startApproved} = await setup();
    const first = await startApproved();
    expect(first).toMatchObject({status: 'running', job_id: expect.stringMatching(/^job_/)});
    expect(body(await start())).toEqual(first);
    expect(runs.size).toBe(1);
    expect(processor.only()).toMatchObject({state: 'authorized', charges: []});
  });

  it('polls for free, then bills the fixed line once and closes with the proof hash of the report', async () => {
    const {processor, runs, tools, startApproved} = await setup();
    const {job_id} = await startApproved();
    expect(body(await tools.get_audit({job_id: String(job_id)}, ALICE))).toMatchObject({status: 'running'});
    expect(processor.only().charges).toEqual([]);

    const run = runs.get('https://shop.example.com/')!;
    run.resolve('0 critical issues');
    await run.promise;
    const done = body(await tools.get_audit({job_id: String(job_id)}, ALICE));
    expect(done).toMatchObject({status: 'delivered', report: '0 critical issues'});
    expect(body(await tools.get_audit({job_id: String(job_id)}, ALICE))).toEqual(done);

    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents, c.actor])).toEqual([[AUDIT.id, AUDIT_PRICE_CENTS, 'user_alice']]);
    expect(held.closed).toEqual({orderId: `ord_${held.checkoutId}`, proofHash: computeProofHash('0 critical issues'), actor: 'user_alice'});
  });

  it('cancels the checkout of a failed job, so the hold is released and nothing is billed', async () => {
    const {processor, runs, tools, startApproved} = await setup();
    const {job_id} = await startApproved();
    const run = runs.get('https://shop.example.com/')!;
    run.reject(new Error('site unreachable'));
    await run.promise.catch(() => undefined);
    expect(body(await tools.get_audit({job_id: String(job_id)}, ALICE))).toMatchObject({status: 'released', error: 'site unreachable'});
    expect(processor.only()).toMatchObject({state: 'cancelled', charges: [], cancelled: {reason: 'audit_failed', actor: 'user_alice'}});
  });

  it('answers not_found to another caller and to no caller, and settles nothing for them', async () => {
    const {processor, runs, tools, startApproved} = await setup();
    const {job_id} = await startApproved();
    const run = runs.get('https://shop.example.com/')!;
    run.resolve('report');
    await run.promise;
    for (const ctx of [BOB, {caller: null}]) {
      const answer = await tools.get_audit({job_id: String(job_id)}, ctx);
      expect(answer.isError).toBe(true);
      expect(body(answer)).toEqual({error: 'not_found', job_id});
    }
    expect(processor.only()).toMatchObject({state: 'authorized', charges: []});
  });

  it('lets a background worker settle the job as the merchant with lane.asMerchant()', async () => {
    const {processor, lane, jobs, runs, startApproved} = await setup();
    const {job_id} = await startApproved();
    const run = runs.get('https://shop.example.com/')!;
    run.resolve('report');
    await run.promise;
    expect(body(await settleAudit(lane.asMerchant(), jobs, jobs.get(String(job_id))!))).toMatchObject({status: 'delivered'});
    expect(processor.only().charges.map((c) => c.actor)).toEqual(['merchant']);
    expect(processor.only().closed?.actor).toBe('merchant');
  });

  it('starts from readTemplateConfig and resolves the caller through authenticateRequest', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain("from './caller.js'");
    expect(server).toContain('resolveCaller: callerOf');
    expect(server).toContain('auditTools(lane, jobs, callerOf)');
    expect(server).not.toMatch(/localhost/);
  });
});
