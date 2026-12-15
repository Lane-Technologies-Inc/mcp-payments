import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {authenticateRequest} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createJobBook} from './jobs.js';
import {acceptDelivery, cancelJob, integrationTools, quoteIntegrationTool, startJob} from './tools.js';

const {port: PORT, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = readTemplateConfig();

const callerOf = (ctx: unknown) => {
  const raw = (ctx as {req?: {raw?: Request}} | undefined)?.req?.raw;
  return raw ? authenticateRequest(raw) : null;
};

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
});

const book = createJobBook();
const tools = integrationTools(lane, book, callerOf);

const server = new MCPServer({name: 'my-quoted-job-server', version: '0.1.0'});
server.tool(quoteIntegrationTool, tools.quote_integration);
server.tool(startJob, tools.start_job);
server.tool(acceptDelivery, tools.accept_delivery);
server.tool(cancelJob, tools.cancel_job);

await server.listen(PORT);
