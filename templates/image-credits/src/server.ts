import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {callerResolver, demoSessions, requestAuthenticator} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createCreditLedger} from './credits.js';
import {buyCredits, creditBalance, creditTools, generateImage} from './tools.js';

const config = readTemplateConfig();
const {port: PORT, host: HOST, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = config;
const callerOf = callerResolver(requestAuthenticator(config));

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
});

const ledger = createCreditLedger();
const tools = creditTools(lane, ledger, callerOf);

const server = new MCPServer({name: 'image-credits', version: '0.1.0'});
server.use(demoSessions());
server.tool(generateImage, tools.generate_image);
server.tool(creditBalance, tools.credit_balance);
server.tool(buyCredits, tools.buy_credits);

await server.listen(PORT, {host: HOST});
