/**
 * @file Runnable entrypoint for the rec court MCP starter template. Validates environment configuration, builds the
 * `mcp-use` server with `@getonlane/mcp-payments`, live `api.rec.us`, and optional Browser Use v4 checkout, and starts
 * listening on `PORT`.
 */

import {createRecCourtServer} from './app.js';
import {readTemplateConfig} from './config.js';

const {port, apiKey, clientId, clientSecret, webhookSecret, resource, rec, browserUse} = readTemplateConfig();

const app = createRecCourtServer({
  ...(apiKey ? {apiKey} : {}),
  ...(clientId && clientSecret ? {clientId, clientSecret} : {}),
  resource,
  rec,
  ...(browserUse ? {browserUse} : {}),
  ...(clientId && !clientSecret ? {headers: {'x-lane-client-id': clientId}} : {}),
  ...(webhookSecret ? {webhookSecret} : {}),
});

await app.listen(port);
process.stdout.write(
  `rec-court-mcp server listening on ${resource.href} (rec_org=${rec.orgSlug}, rec_auth=${app.backend.recAuthConfigured}, browser_use=${app.backend.browserUseConfigured}, commit=${app.backend.commitMode})\n`,
);
