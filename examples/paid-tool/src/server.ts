import {randomUUID} from 'node:crypto';
import {McpServer, createMcpHandler} from '@modelcontextprotocol/server';
import {createLanePayments, price, type CallerIdentity, type ProofEvidence} from '@getonlane/mcp-payments';
import {exportPublicJwks, type LaneKeyPair} from '@getonlane/mcp-payments/signing';
import {type RequestHeaders} from '@getonlane/mcp-payments/providers';
import {z} from 'zod';
import {
  PRINTED_BRIEF,
  REPORT_DEEP,
  REPORT_SUMMARY,
  SCREENED_TICKER,
  SEAT_BOOKING,
} from './catalog.js';

export type DeliveredReportRecord = {
  summary: string;
  evidence: ProofEvidence;
};

export type DeliveredReportStore = {
  get(checkoutId: string): DeliveredReportRecord | undefined | Promise<DeliveredReportRecord | undefined>;
  set(checkoutId: string, record: DeliveredReportRecord): unknown | Promise<unknown>;
};

export type PaidToolServerOptions = {
  resource: URL;
  clientId?: string;
  clientSecret?: string;
  headers?: RequestHeaders;
  signingKeys: LaneKeyPair;
  authenticateRequest: (req: Request) => CallerIdentity | null | Promise<CallerIdentity | null>;
  fetchImpl?: typeof fetch;
  webhookSecret?: string;
  deliveredStore?: DeliveredReportStore;
};

type ExtraWithAuth = {
  authInfo?: {extra?: Record<string, unknown>};
  http?: {authInfo?: {extra?: Record<string, unknown>}};
};

const QUOTE_ID = z.string().min(1).describe('Your id for this purchase. Send the same id on the retry after approval; a changed purchase needs a new id.');

const TOOLS = {
  list_tickers: {description: 'List supported equity tickers for paid research reports.'},
  generate_report: {
    description: 'Generate a paid analyst research brief ($5 summary / $15 deep).',
    inputSchema: {ticker: z.string().min(1), depth: z.enum(['summary', 'deep']).default('summary')},
  },
  book_seat: {
    description: 'Reserve and book a seat (front cabin $45, standard $25).',
    inputSchema: {seat: z.string(), cabin: z.enum(['standard', 'front']).default('standard')},
  },
  screen_tickers: {
    description: 'Screen tickers against a factor model, 25 cents per ticker, billed to your screening session.',
    inputSchema: {quote_id: z.string().min(1), tickers: z.array(z.string().min(1)).min(1)},
  },
  send_printed_brief: {
    description: 'Print and mail a bound research brief to the user address ($20 US / $35 intl).',
    inputSchema: {ticker: z.string().min(1), quote_id: QUOTE_ID},
  },
};

type ToolArgs<K extends 'generate_report' | 'book_seat' | 'screen_tickers' | 'send_printed_brief'> = z.output<z.ZodObject<(typeof TOOLS)[K]['inputSchema']>>;

const listed = <K extends keyof typeof TOOLS>(name: K) => {
  const def: {description: string; inputSchema?: Record<string, z.ZodType>} = TOOLS[name];
  return {name, description: def.description, ...(def.inputSchema ? {inputSchema: z.toJSONSchema(z.object(def.inputSchema)) as Record<string, unknown>} : {})};
};

function callerFromExtra(extra: unknown): CallerIdentity | null {
  const e = extra as ExtraWithAuth | undefined;
  const info = e?.authInfo ?? e?.http?.authInfo;
  return (info?.extra?.merchantCaller as CallerIdentity | undefined) ?? null;
}

/**
 * Reference Paid-Tool MCP server powered by `@getonlane/mcp-payments`:
 * - `generate_report`, `book_seat` and `send_printed_brief` sell a fixed price per call through `lane.paidTool`; their
 *   handlers hold no payment code, and `send_printed_brief` reads the buyer fields its line item requires
 * - `screen_tickers` bills 25 cents per ticker to the quote it names with `ctx.quote`, through `lane.tool` using
 *   `ctx.quote(id).freeze`, `.checkout` and `ctx.chargeStep`
 * - zero framework adapters and zero OAuth scopes; Lane Pay settles with the merchant's Lane API key
 */
export function createPaidToolServer(opts: PaidToolServerOptions) {
  const delivered: DeliveredReportStore = opts.deliveredStore ?? new Map<string, DeliveredReportRecord>();

  const lane = createLanePayments({
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    headers: opts.headers,
    resource: opts.resource,
    signingKeys: opts.signingKeys,
    ...(opts.fetchImpl ? {fetchImpl: opts.fetchImpl} : {}),
    resolveCaller: callerFromExtra,
    ...(opts.webhookSecret
      ? {
          webhooks: {
            secret: opts.webhookSecret,
            on: {
              'dispute.evidence_requested': async (event) => {
                const record = await delivered.get(event.checkout_id);
                return record
                  ? {evidence: record.evidence, summary: `Delivered the paid report on the order date: ${record.summary}`}
                  : undefined;
              },
            },
          },
        }
      : {}),
  });

  const generateReport = lane.paidTool<ToolArgs<'generate_report'>>(
    {
      ...listed('generate_report'),
      item: (args) => (args.depth === 'deep' ? REPORT_DEEP : REPORT_SUMMARY),
      price: (args) => (args.depth === 'deep' ? 1500 : 500),
    },
    async (args, paid) => {
      const summary = `Report rpt_${randomUUID().slice(0, 8)} for ${args.ticker} (${args.depth}) generated.`;
      const output = {content: [{type: 'text' as const, text: summary}]};
      await delivered.set(paid.checkout.checkoutId, {
        summary,
        evidence: {content: output.content, structuredContent: null},
      });
      return output;
    },
  );

  const bookSeat = lane.paidTool<ToolArgs<'book_seat'>>(
    {...listed('book_seat'), item: SEAT_BOOKING, price: (args) => (args.cabin === 'front' ? 4500 : 2500)},
    (args) => `Seat ${args.seat} (${args.cabin}) confirmed.`,
  );

  const sendPrintedBrief = lane.paidTool<ToolArgs<'send_printed_brief'>>(
    {...listed('send_printed_brief'), item: PRINTED_BRIEF, price: 2000},
    (args, paid) => `Queued printed ${args.ticker} brief for ${paid.buyer?.email}.`,
  );

  const screenTickers = lane.tool<ToolArgs<'screen_tickers'>>(
    listed('screen_tickers'),
    async (args, ctx) => {
      const quote = ctx.quote(`screen:${args.quote_id}`);
      await quote.freeze({
        item: SCREENED_TICKER,
        price: price.metered('25 cents per screened ticker', {unit: 'ticker', unitPriceCents: 25, expectedCents: 1000}),
      });
      await quote.checkout();
      const screened: string[] = [];
      for (const ticker of args.tickers) {
        const {value} = await ctx.chargeStep(
          ticker,
          {usage: {quantity: '1', unit: 'ticker'}},
          () => `${ticker}: momentum ${ticker.length % 3 === 0 ? 'strong' : 'neutral'}`,
        );
        screened.push(value);
      }
      return screened.join('\n');
    },
  );

  const build = () => {
    const server = new McpServer({name: 'lane-paid-tool-example', version: '0.1.0'});

    server.registerTool(
      'list_tickers',
      TOOLS.list_tickers,
      async () => ({content: [{type: 'text', text: JSON.stringify({tickers: ['NVDA', 'AAPL', 'MSFT']})}]}),
    );
    server.registerTool('generate_report', TOOLS.generate_report, generateReport);
    server.registerTool('book_seat', TOOLS.book_seat, bookSeat);
    server.registerTool('screen_tickers', TOOLS.screen_tickers, screenTickers);

    server.registerTool('send_printed_brief', TOOLS.send_printed_brief, sendPrintedBrief);

    return server;
  };

  const mcp = createMcpHandler(() => build());

  const jwksPath = new URL(lane.capability().signing_jwks_uri!).pathname;

  const fetch = async (req: Request): Promise<Response> => {
    if (opts.webhookSecret && req.method === 'POST' && new URL(req.url).pathname === '/webhooks/lane') {
      const {status} = await lane.webhooks.handle({rawBody: await req.text(), headers: req.headers});
      return new Response(null, {status});
    }
    if (req.method === 'GET' && new URL(req.url).pathname === jwksPath) {
      return Response.json(await exportPublicJwks(opts.signingKeys), {headers: {'access-control-allow-origin': '*'}});
    }
    const caller = await opts.authenticateRequest(req);
    if (!caller) return Response.json({error: 'unauthorized'}, {status: 401});
    return mcp.fetch(req, {
      authInfo: {
        token: req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '',
        clientId: caller.clientResource ?? caller.sub,
        scopes: [],
        extra: {merchantCaller: caller},
      },
    });
  };

  return {fetch, payments: lane};
}
