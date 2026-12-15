import {
  PaymentNotAdmitted,
  computeProofHash,
  defineLineItem,
  price,
  type CallerIdentity,
  type LanePayments,
  type McpToolResult,
} from '@getonlane/mcp-payments';
import {z} from 'zod';
import type {Job, JobBook} from './jobs.js';

export const INTEGRATION = defineLineItem({
  id: 'integration-build',
  title: 'Integration build',
  description: 'A custom API integration, billed on accepted delivery, up to the quote.',
});

const BASE_CENTS = 5000;
const CENTS_PER_ENDPOINT = 1500;

const spec = {
  system: z.string().min(1).describe('The system to integrate with.'),
  endpoints: z.array(z.string().min(1)).min(1).max(20).describe('The endpoints the integration must serve.'),
};

export const quoteIntegrationTool = {
  name: 'quote_integration',
  description: 'Quote an integration build. Free. Answers quote_cents, the most the build can cost, and the acceptance criteria.',
  schema: z.object(spec),
};

export const startJob = {
  name: 'start_job',
  description: 'Start an integration build. The buyer approves up to the quote; Lane bills the final amount only when the buyer accepts the delivery.',
  schema: z.object({
    job_id: z.string().min(1).describe('Your id for this job. Send the same id on the retry after approval; a new job needs a new id.'),
    ...spec,
  }),
};

export const acceptDelivery = {
  name: 'accept_delivery',
  description: 'Accept the delivery of a job. Bills the final amount when every criterion passes; otherwise answers revise with the failed criteria.',
  schema: z.object({job_id: z.string().min(1)}),
};

export const cancelJob = {
  name: 'cancel_job',
  description: 'Cancel a job that is not accepted. Lane releases the hold on the buyer funds.',
  schema: z.object({job_id: z.string().min(1)}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

export function quoteIntegration(input: {system: string; endpoints: readonly string[]}) {
  return {
    quoteCents: BASE_CENTS + CENTS_PER_ENDPOINT * input.endpoints.length,
    criteria: [`Connects to ${input.system}`, ...input.endpoints.map((e) => `${e} passes its contract test`)],
  };
}

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

const view = (job: Job) => ({
  job_id: job.jobId,
  status: job.status,
  quote_cents: job.quoteCents,
  criteria: job.criteria,
  ...(job.status === 'accepted' ? {amount_cents: job.delivery.amountCents} : {}),
});

const quoteIdOf = (jobId: string) => `job:${jobId}`;

export function integrationTools<Ctx>(lane: LanePayments<Ctx>, book: JobBook, callerOf: CallerOf<Ctx>) {
  return {
    quote_integration: async (args: z.output<typeof quoteIntegrationTool.schema>): Promise<McpToolResult> => {
      const {quoteCents, criteria} = quoteIntegration(args);
      return text({quote_cents: quoteCents, criteria});
    },
    start_job: lane.tool<z.output<typeof startJob.schema>>(
      {name: startJob.name, description: startJob.description, inputSchema: z.toJSONSchema(startJob.schema) as Record<string, unknown>},
      async (args, ctx) => {
        const {quoteCents, criteria} = quoteIntegration(args);
        const quote = ctx.quote(quoteIdOf(args.job_id));
        await quote.freeze({
          item: INTEGRATION,
          price: price.variable(`Up to $${(quoteCents / 100).toFixed(2)}, billed on accepted delivery`, {maxCentsPerCharge: quoteCents}),
          maximumTotalCents: quoteCents,
          tool: startJob.name,
          args,
        });
        const paid = await quote.checkout();
        return view(book.open({jobId: args.job_id, sub: paid.caller.sub, checkoutId: paid.checkoutId, quoteCents, criteria}));
      },
    ),
    accept_delivery: async (args: z.output<typeof acceptDelivery.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      const job = caller ? book.get(caller.sub, args.job_id) : null;
      if (!caller || !job) return text({error: 'not_found', job_id: args.job_id}, true);
      if (job.status !== 'delivered') return text(view(job));
      const failed = job.criteria.filter((c) => job.delivery.checks[c] !== true);
      if (failed.length > 0) return text({job_id: job.jobId, status: 'revise', failed});
      const quote = lane.fromContext(ctx).quote(quoteIdOf(job.jobId));
      try {
        await quote.emitCharge({lineItemId: INTEGRATION.id, amountCents: job.delivery.amountCents, idempotencyKey: `${job.checkoutId}:${INTEGRATION.id}:final`});
      } catch (err) {
        if (err instanceof PaymentNotAdmitted) return err.result;
        throw err;
      }
      const closed = await quote.close({proofHash: computeProofHash(job.delivery.artifact)});
      if (!closed.ok) return closed.response;
      return text(view(book.accept(caller.sub, job.jobId)));
    },
    cancel_job: async (args: z.output<typeof cancelJob.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return text({error: 'not_found', job_id: args.job_id}, true);
      const cancelled = await lane.fromContext(ctx).quote(quoteIdOf(args.job_id)).cancel({reason: 'cancelled_by_buyer'});
      if (!cancelled.ok) return cancelled.response;
      book.cancel(caller.sub, args.job_id);
      return cancelled.result;
    },
  };
}
