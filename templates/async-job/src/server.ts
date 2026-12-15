import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {authenticateRequest} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createAuditQueue} from './jobs.js';
import {auditTools, getAudit, startAudit} from './tools.js';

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

const jobs = createAuditQueue(async (url) => `Audit of ${url}: 0 critical issues.`);
const tools = auditTools(lane, jobs, callerOf);

const server = new MCPServer({name: 'my-async-job-server', version: '0.1.0'});
server.tool(startAudit, tools.start_audit);
server.tool(getAudit, tools.get_audit);

await server.listen(PORT);
