import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {McpServer, createMcpHandler} from '@modelcontextprotocol/server';
import {z} from 'zod';
import {
  computeProofHash,
  createLanePayments,
  FixedPrice,
} from '@getonlane/mcp-payments';

const HOST = process.env.HOST ?? '127.0.0.1';
const PORT = Number(process.env.PORT ?? 4200);
const BASE_URL = `http://${HOST}:${PORT}`;
const RESOURCE = process.env.LANE_MERCHANT_RESOURCE ?? `${BASE_URL}/mcp`;
const LANE_CLIENT_ID = process.env.LANE_CLIENT_ID;
const LANE_CLIENT_SECRET = process.env.LANE_CLIENT_SECRET;
if (!LANE_CLIENT_ID || !LANE_CLIENT_SECRET) {
  throw new Error('Set LANE_CLIENT_ID (mcpc_...) and LANE_CLIENT_SECRET (mcps_test_...) to start the demo server');
}

function resolveDemoCaller(extra) {
  const auth = extra?.authInfo ?? extra?.http?.authInfo;
  if (auth?.extra?.caller) return auth.extra.caller;
  if (typeof extra?.sessionId === 'string' && extra.sessionId.trim() !== '') {
    return {sub: `demo:${extra.sessionId}`};
  }
  return null;
}

const lane = createLanePayments({
  resource: new URL(RESOURCE),
  resolveCaller: resolveDemoCaller,
});

await lane.lineItems.sync(
  [
    {
      id: 'text-report',
      title: 'Text Analysis Report',
      description: 'Word, character, and sentiment report with dynamic pricing at checkout.',
      metadata: {internal_sku: 'RPT-TXT-01'},
    },
  ],
  {mode: 'upsert'},
);

const textReport = {
  description: 'Generate a paid text report ($0.25 base + $0.10 per 1,000 chars).',
  inputSchema: {
    text: z.string().min(1),
    session_id: z.string().min(1).describe('Your billing session id for this purchase. Send the same id on the retry after approval; a changed purchase needs a new id.'),
    customerId: z.string().optional(),
  },
};

lane.registerTools([
  {name: 'text_report', description: textReport.description, inputSchema: z.toJSONSchema(z.object(textReport.inputSchema))},
]);

function buildMcpServer() {
  const server = new McpServer({name: 'lane-example-merchant', version: '0.1.0'});

  server.registerTool(
    'text_report',
    textReport,
    async (args, extra) => {
      const blocks = Math.max(1, Math.ceil(args.text.length / 1000));
      const amountCents = 25 + (blocks - 1) * 10;
      const payment = await lane.fromContext(extra).startBillingSession({
        tool: 'text_report',
        sessionId: args.session_id,
        args,
        lineItemId: 'text-report',
        price: new FixedPrice({amount_cents: amountCents}),
        ...(args.customerId ? {customerId: args.customerId} : {}),
      });
      if (!payment.paid) return payment.response;

      const report = {
        status: 'paid_and_delivered',
        checkout_id: payment.checkout.checkoutId,
        amount_cents: amountCents,
        words: args.text.trim().split(/\s+/).length,
        chars: args.text.length,
      };
      return payment.withReceipt({
        orderId: `ord_${randomUUID().slice(0, 8)}`,
        proofHash: computeProofHash(report),
        content: [{type: 'text', text: JSON.stringify(report, null, 2)}],
      });
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(() => buildMcpServer());

const httpServer = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', BASE_URL);
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true, mcp: RESOURCE}));
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
      else if (v !== undefined) headers.set(k, v);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const chunks = [];
    if (hasBody) {
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const webRes = await mcpHandler.fetch(
      new Request(url, {
        method: req.method,
        headers,
        ...(hasBody && chunks.length > 0 ? {body: Buffer.concat(chunks)} : {}),
      }),
    );
    res.statusCode = webRes.status;
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await webRes.arrayBuffer()));
  })();
});

httpServer.listen(PORT, HOST, () => {
  console.log(`Merchant example MCP server listening at ${RESOURCE}`);
});
