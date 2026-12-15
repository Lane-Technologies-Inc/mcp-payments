import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {authenticateRequest} from './caller.js';
import {readTemplateConfig} from './config.js';
import {RESEARCH_BUDGET, extract, finishTask, researchTools, search, type Research} from './tools.js';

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
  variableBudget: RESEARCH_BUDGET,
});

const research: Research = {
  search: async (query, limit) => [{title: `Results for ${query}`, url: 'https://example.com/'}].slice(0, limit),
  extract: async (url) => ({source: url}),
};
const tools = researchTools(lane, research, callerOf);

const server = new MCPServer({name: 'my-metered-session-server', version: '0.1.0'});
server.tool(search, tools.search);
server.tool(extract, tools.extract);
server.tool(finishTask, tools.finish_task);

await server.listen(PORT);
