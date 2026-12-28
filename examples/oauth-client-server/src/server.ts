/**
 * @file Runnable entrypoint for the OAuth 2.1 protected MCP payments server.
 */

import {createOAuthPaidServer} from './app.js';
import {readOAuthServerConfig} from './config.js';

const cfg = readOAuthServerConfig();

const app = await createOAuthPaidServer({
  resource: cfg.resource,
  clientId: cfg.clientId,
  clientSecret: cfg.clientSecret,
  ...(cfg.webhookSecret ? {webhookSecret: cfg.webhookSecret} : {}),
  ...(cfg.oauthIssuer
    ? {
        oauth: {
          issuer: cfg.oauthIssuer,
          ...(cfg.oauthJwksUri ? {jwksUri: cfg.oauthJwksUri} : {}),
          scopesSupported: cfg.oauthScopes,
          requiredScopes: cfg.oauthScopes.includes('mcp:tools') ? ['mcp:tools'] : [],
        },
      }
    : {
        devAuthServer: cfg.devAuthServer ? {defaultSubject: cfg.devSubject} : false,
      }),
});

await app.listen(cfg.port, cfg.devAuthServer ? {host: '127.0.0.1'} : undefined);
process.stdout.write(
  `OAuth MCP server listening on ${cfg.resource.href} (issuer=${app.verifier.issuer}, devAuthServer=${Boolean(app.devAuthServer)})\n`,
);
