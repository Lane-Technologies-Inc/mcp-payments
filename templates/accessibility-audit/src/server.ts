import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {auditSite} from './audit.js';
import {callerResolver, demoSessions, requestAuthenticator} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createAuditQueue} from './jobs.js';
import {auditTools, getAudit, startAudit} from './tools.js';

const config = readTemplateConfig();
const {port: PORT, host: HOST, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = config;
const callerOf = callerResolver(requestAuthenticator(config));

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
});

const jobs = createAuditQueue(auditSite);
const tools = auditTools(lane, jobs, callerOf);

const server = new MCPServer({name: 'accessibility-audit', version: '0.1.0'});
server.use(demoSessions());
server.tool(startAudit, tools.start_audit);
server.tool(getAudit, tools.get_audit);

await server.listen(PORT, {host: HOST});
