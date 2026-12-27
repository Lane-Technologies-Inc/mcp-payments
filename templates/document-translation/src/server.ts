import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {callerResolver, demoSessions, requestAuthenticator} from './caller.js';
import {readTemplateConfig} from './config.js';
import {TRANSLATION_BUDGET, callIdMiddleware, callIdOf, detectLanguageTool, finishTask, translateTool, translationTools} from './tools.js';

const config = readTemplateConfig();
const {port: PORT, host: HOST, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = config;
const callerOf = callerResolver(requestAuthenticator(config));

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
  resolveCallId: callIdOf,
  variableBudget: TRANSLATION_BUDGET,
});

const tools = translationTools(lane, callerOf);

const server = new MCPServer({name: 'document-translation', version: '0.1.0'});
server.use(demoSessions());
server.use(callIdMiddleware());
server.tool(detectLanguageTool, tools.detect_language);
server.tool(translateTool, tools.translate);
server.tool(finishTask, tools.finish_task);

await server.listen(PORT, {host: HOST});
