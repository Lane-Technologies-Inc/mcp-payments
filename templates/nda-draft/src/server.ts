import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {callerResolver, demoSessions, requestAuthenticator} from './caller.js';
import {readTemplateConfig} from './config.js';
import {draftNdaTool, listTemplates, ndaTools} from './tools.js';

const config = readTemplateConfig();
const {port: PORT, host: HOST, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = config;
const callerOf = callerResolver(requestAuthenticator(config));

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
});

const tools = ndaTools(lane);

const server = new MCPServer({name: 'nda-draft', version: '0.1.0'});
server.use(demoSessions());
server.tool(listTemplates, tools.list_templates);
server.tool(draftNdaTool, tools.draft_nda);

await server.listen(PORT, {host: HOST});
