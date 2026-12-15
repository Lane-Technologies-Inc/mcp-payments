import {randomUUID} from 'node:crypto';
import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {authenticateRequest} from './caller.js';
import {readTemplateConfig} from './config.js';

const {port: PORT, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = readTemplateConfig();

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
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
    quote_id: z.string().min(1).describe('Your id for this purchase. Send the same id on the retry after approval; a changed purchase needs a new id.'),
  }),
};

const server = new MCPServer({name: 'my-mcp-use-server', version: '0.1.0'});

server.tool(
  generateReport,
  lane.paidTool<z.output<typeof generateReport.schema>>(
    {
      name: generateReport.name,
      description: generateReport.description,
      inputSchema: z.toJSONSchema(generateReport.schema) as Record<string, unknown>,
      price: 500,
    },
    (args) => `Generated paid report rpt_${randomUUID().slice(0, 8)} for "${args.topic}".`,
  ),
);

await server.listen(PORT);
console.log(`mcp-use server listening on ${RESOURCE.href}`);
