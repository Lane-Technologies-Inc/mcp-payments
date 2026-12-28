import {
  PaymentNotAdmitted,
  computeProofHash,
  defineLineItem,
  type CallerClient,
  type CallerIdentity,
  type LanePayments,
  type McpToolResult,
  type MerchantClient,
} from '@getonlane/mcp-payments';
import {z} from 'zod';
import type {AuditJob, AuditQueue} from './jobs.js';

export const AUDIT = defineLineItem({
  id: 'accessibility-audit',
  title: 'Website accessibility audit',
  description: 'A WCAG 2.2 A and AA audit of every page of one website, billed when the report is ready.',
});
export const AUDIT_PRICE_CENTS = 2500;

export const startAudit = {
  name: 'start_audit',
  description:
    'Start a WCAG 2.2 accessibility audit of a website ($25.00, held at approval and billed only when the report is ready; a failed audit is not billed). Answers a job_id to poll with get_audit. The first call answers payment_required; call again with the same url after the buyer approves.',
  schema: z.object({url: z.url().describe('The home page of the website to audit, for example https://harborview-bakery.example/')}),
};

export const getAudit = {
  name: 'get_audit',
  description: 'Read the status and progress of an audit job, and the report with every issue and its WCAG criterion when it is ready. Free; poll every few seconds.',
  schema: z.object({job_id: z.string().min(1).describe('The job_id that start_audit answered.')}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

const view = (jobs: AuditQueue, job: AuditJob) => ({
  job_id: job.jobId,
  url: job.url,
  status: job.status,
  ...(job.status === 'running' ? {progress: {polls: job.polls, of: jobs.pollsToFinish}} : {}),
  ...('report' in job ? {report: job.report} : {}),
  ...('error' in job ? {error: job.error} : {}),
});

export async function settleAudit(client: CallerClient | MerchantClient, jobs: AuditQueue, job: AuditJob): Promise<McpToolResult> {
  const {checkoutId} = job;
  if (job.status === 'completed') {
    try {
      await client.emitCharge({checkoutId, lineItemId: AUDIT.id, idempotencyKey: `${checkoutId}:${AUDIT.id}`});
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      throw err;
    }
    const closed = await client.close({checkoutId, orderId: `ord_${checkoutId}`, proofHash: await computeProofHash(job.report)});
    if (!closed.ok) return closed.response;
    return text(view(jobs, jobs.update(job.jobId, {status: 'delivered', report: job.report})));
  }
  if (job.status === 'failed') {
    const cancelled = await client.cancel({checkoutId, reason: 'audit_failed'});
    if (!cancelled.ok) return cancelled.response;
    return text(view(jobs, jobs.update(job.jobId, {status: 'released', error: job.error})));
  }
  return text(view(jobs, job));
}

export function auditTools<Ctx>(lane: LanePayments<Ctx>, jobs: AuditQueue, callerOf: CallerOf<Ctx>) {
  return {
    start_audit: lane.tool<z.output<typeof startAudit.schema>>(
      {name: startAudit.name, description: startAudit.description, inputSchema: z.toJSONSchema(startAudit.schema) as Record<string, unknown>},
      async (args, ctx) => {
        const quote = ctx.quote(`audit:${new URL(args.url).origin}`);
        await quote.freeze({item: AUDIT, price: AUDIT_PRICE_CENTS, tool: startAudit.name, args, newCheckout: true});
        const paid = await quote.checkout();
        return view(jobs, jobs.enqueue({sub: paid.caller.sub, checkoutId: paid.checkoutId, url: args.url}));
      },
    ),
    get_audit: async (args: z.output<typeof getAudit.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      const known = jobs.get(args.job_id);
      if (!caller || !known || known.sub !== caller.sub) return text({error: 'not_found', job_id: args.job_id}, true);
      return settleAudit(lane.fromContext(ctx), jobs, jobs.poll(args.job_id)!);
    },
  };
}
