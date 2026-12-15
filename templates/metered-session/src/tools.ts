import {
  computeProofHash,
  defineLineItem,
  price,
  type CallerIdentity,
  type LanePayments,
  type McpToolResult,
  type VariableBudget,
} from '@getonlane/mcp-payments';
import {z} from 'zod';

export type SearchHit = {title: string; url: string};

export type Research = {
  search(query: string, limit: number): Promise<SearchHit[]>;
  extract(url: string): Promise<Record<string, string>>;
};

export const RESEARCH_BUDGET = {name: 'research', maximumTotalCents: 500} as const satisfies VariableBudget;
export const MAX_RESULTS = 10;
export const CENTS_PER_FIELD = 5;
export const MAX_EXTRACT_CENTS = 25;

export const SEARCH_RESULT = defineLineItem({id: 'search-result', title: 'Search result', description: 'One result of a web search.'});
export const PAGE_EXTRACT = defineLineItem({id: 'page-extract', title: 'Page extraction', description: 'Structured fields from one web page.'});

export const search = {
  name: 'search',
  description: `Search the web. $0.02 per query plus $0.01 per result, up to ${MAX_RESULTS} results. Draws on your research budget.`,
  schema: z.object({query: z.string().min(1)}),
};

export const extract = {
  name: 'extract',
  description: 'Extract structured fields from a web page. $0.05 per field, at most $0.25 per page; a page with no fields is free. Draws on your research budget.',
  schema: z.object({url: z.url()}),
};

export const finishTask = {
  name: 'finish_task',
  description: 'Close your research budget when the task is done. Lane releases what you did not spend.',
  schema: z.object({}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const listed = (tool: {name: string; description: string; schema: z.ZodObject}) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
});

export function researchTools<Ctx>(lane: LanePayments<Ctx>, research: Research, callerOf: CallerOf<Ctx>) {
  return {
    search: lane.paidTool<z.output<typeof search.schema>>(
      {
        ...listed(search),
        item: SEARCH_RESULT,
        price: price.metered('$0.01 per result', {unit: 'result', unitPriceCents: 1}),
        maxUnitsPerCall: MAX_RESULTS,
        callFee: price.metered('$0.02 per query', {unit: 'call', unitPriceCents: 2}),
      },
      async (args, call) => {
        const hits = await research.search(args.query, MAX_RESULTS);
        if (hits.length > 0) call.charge({units: hits.length});
        call.evidence(computeProofHash({query: args.query, hits}));
        return {query: args.query, hits};
      },
    ),
    extract: lane.paidTool<z.output<typeof extract.schema>>(
      {
        ...listed(extract),
        item: PAGE_EXTRACT,
        price: price.variable('$0.05 per field, at most $0.25 per page', {maxCentsPerCharge: MAX_EXTRACT_CENTS}),
      },
      async (args, call) => {
        const fields = await research.extract(args.url);
        call.charge({cents: Math.min(MAX_EXTRACT_CENTS, Object.keys(fields).length * CENTS_PER_FIELD)});
        call.evidence(computeProofHash({url: args.url, fields}));
        return {url: args.url, fields};
      },
    ),
    finish_task: async (_args: z.output<typeof finishTask.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return {isError: true, content: [{type: 'text', text: JSON.stringify({error: 'caller_unauthenticated'})}]};
      const released = await lane.release(caller);
      return released.ok ? released.result : released.response;
    },
  };
}
