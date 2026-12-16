import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {callerResolver, demoSessions, requestAuthenticator} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createDesignBook} from './designs.js';
import {acceptDelivery, cancelDesign, deliverConcepts, designTools, quoteLogoTool, startDesign} from './tools.js';

const config = readTemplateConfig();
const {port: PORT, host: HOST, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = config;
const callerOf = callerResolver(requestAuthenticator(config));

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
});

const book = createDesignBook();
const tools = designTools(lane, book, callerOf);

const server = new MCPServer({name: 'logo-design', version: '0.1.0'});
server.use(demoSessions());
server.tool(quoteLogoTool, tools.quote_logo);
server.tool(startDesign, tools.start_design);
server.tool(deliverConcepts, tools.deliver_concepts);
server.tool(acceptDelivery, tools.accept_delivery);
server.tool(cancelDesign, tools.cancel_design);

await server.listen(PORT, {host: HOST});
