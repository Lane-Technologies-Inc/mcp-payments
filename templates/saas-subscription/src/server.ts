import {MCPServer} from 'mcp-use';
import {createLanePayments} from '@getonlane/mcp-payments';
import {analyticsTools, exportReportTool, siteOverviewTool} from './analytics-tools.js';
import {callerResolver, demoSessions, requestAuthenticator} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createEntitlementStore} from './entitlements.js';
import {cancelSubscription, readWebhookSecret, subscribe, subscriptionStatus, subscriptionTools, subscriptionWebhooks} from './tools.js';

const config = readTemplateConfig();
const {port: PORT, host: HOST, clientId: LANE_CLIENT_ID, clientSecret: LANE_CLIENT_SECRET, resource: RESOURCE} = config;
const callerOf = callerResolver(requestAuthenticator(config));
const LANE_WEBHOOK_SECRET = readWebhookSecret(process.env, LANE_CLIENT_SECRET);

const store = createEntitlementStore();

const lane = createLanePayments({
  clientId: LANE_CLIENT_ID,
  clientSecret: LANE_CLIENT_SECRET,
  resource: RESOURCE,
  resolveCaller: callerOf,
  ...(LANE_WEBHOOK_SECRET ? {webhooks: {secret: LANE_WEBHOOK_SECRET, on: subscriptionWebhooks(store)}} : {}),
});

const tools = subscriptionTools(lane, store, callerOf);
const analytics = analyticsTools(store, callerOf);

const server = new MCPServer({name: 'saas-subscription', version: '0.1.0'});
server.use(demoSessions());
server.tool(siteOverviewTool, analytics.site_overview);
server.tool(exportReportTool, analytics.export_report);
server.tool(subscribe, tools.subscribe);
server.tool(subscriptionStatus, tools.subscription_status);
server.tool(cancelSubscription, tools.cancel_subscription);
if (LANE_WEBHOOK_SECRET) {
  server.post('/webhooks/lane', async (c) => {
    const {status} = await lane.webhooks.handle({rawBody: await c.req.text(), headers: c.req.raw.headers});
    return new Response(null, {status});
  });
}

await server.listen(PORT, {host: HOST});
