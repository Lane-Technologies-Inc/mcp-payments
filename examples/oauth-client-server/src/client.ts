/**
 * @file Runnable CLI OAuth 2.1 MCP client: discovers RFC 9728 / RFC 8414 metadata, registers via RFC 7591 DCR (or uses
 * pre-configured credentials), authenticates with PKCE S256 or `client_credentials`, lists tools, and calls `whoami`.
 */

import {readOAuthClientConfig} from './config.js';
import {OAuthMcpClient} from './oauth-client.js';

const cfg = readOAuthClientConfig();

const oauthClient = new OAuthMcpClient({
  mcpUrl: cfg.mcpUrl,
  clientName: cfg.clientName,
  grantType: cfg.grantType,
  ...(cfg.clientId ? {clientId: cfg.clientId} : {}),
  ...(cfg.clientSecret ? {clientSecret: cfg.clientSecret} : {}),
  ...(cfg.scopes ? {scopes: cfg.scopes} : {}),
  ...(cfg.loginHint ? {loginHint: cfg.loginHint} : {}),
  onAuthorizationUrl: (url) => {
    process.stdout.write(`Open this URL in your browser to authorize:\n${url.href}\n`);
  },
});

const mcp = await oauthClient.connectMcpClient();
try {
  const {tools} = await mcp.listTools();
  process.stdout.write(`Connected to ${cfg.mcpUrl.href} (${tools.length} tools: ${tools.map((t) => t.name).join(', ')})\n`);

  if (tools.some((t) => t.name === 'whoami')) {
    const res = await mcp.callTool({name: 'whoami', arguments: {}});
    process.stdout.write(`whoami: ${JSON.stringify(res.structuredContent ?? res.content, null, 2)}\n`);
  }
} finally {
  await mcp.close();
}
