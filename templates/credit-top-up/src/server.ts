import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {authenticateRequest} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createCreditLedger} from './credits.js';
import {buyCredits, creditTools, extractWebsite, type ExtractPage} from './tools.js';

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

const ledger = createCreditLedger();
const extractPage: ExtractPage = async (url) => ({source: url});
const tools = creditTools(lane, ledger, extractPage, callerOf);

const server = new MCPServer({name: 'my-credit-top-up-server', version: '0.1.0'});
server.tool(buyCredits, tools.buy_credits);
server.tool(extractWebsite, tools.extract_website);

await server.listen(PORT);
