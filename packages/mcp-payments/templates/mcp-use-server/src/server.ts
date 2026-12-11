import {randomUUID} from 'node:crypto';
import {MCPServer} from 'mcp-use';
import {computeProofHash, createLanePayments, FixedPrice} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {authenticateRequest} from './caller.js';
import {readTemplateConfig} from './config.js';

const {port: PORT, apiKey: LANE_API_KEY, clientId: LANE_CLIENT_ID, resource: RESOURCE} = readTemplateConfig();

const lane = createLanePayments({
  auth: {type: 'bearer_api_key', apiKey: LANE_API_KEY},
  resource: RESOURCE,
  ...(LANE_CLIENT_ID ? {lane: {clientId: LANE_CLIENT_ID}} : {}),
  resolveCaller: (ctx: unknown) => {
    const raw = (ctx as {req?: {raw?: Request}} | undefined)?.req?.raw;
    return raw ? authenticateRequest(raw) : null;
  },
});

const generateReport = {
  name: 'generate_report',
  description: 'Generate a paid report ($5.00 per report).',
  schema: z.object({
    topic: z.string().min(1),
    cart_id: z.string().min(1).describe('Your id for this purchase. Send the same id on the retry after approval; a changed purchase needs a new id.'),
  }),
};

const server = new MCPServer({name: 'my-mcp-use-server', version: '0.1.0'});

server.tool(generateReport, async (args, ctx) => {
  const payment = await lane.fromContext(ctx).requirePayment({
    tool: generateReport.name,
    cartId: args.cart_id,
    args,
    price: new FixedPrice({amount_cents: 500}),
  });
  if (!payment.paid) return payment.response;

  const report = `Generated paid report for "${args.topic}".`;
  return payment.withReceipt({
    orderId: `rpt_${randomUUID().slice(0, 8)}`,
    proofHash: computeProofHash(report),
    content: [{type: 'text', text: report}],
  });
});

lane.registerTools([
  {name: generateReport.name, description: generateReport.description, inputSchema: z.toJSONSchema(generateReport.schema)},
]);

await server.listen(PORT);
console.log(`mcp-use server listening on ${RESOURCE.href}`);
