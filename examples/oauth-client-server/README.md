# OAuth 2.1 MCP Client & Paid Server Template (`mcp-use` + `@getonlane/mcp-payments` + `jose`)

Copy-and-deploy starter template for an **OAuth 2.1 protected MCP server** wired to [`@getonlane/mcp-payments`](https://www.npmjs.com/package/@getonlane/mcp-payments) alongside a **reusable MCP OAuth 2.1 client** built on [`@modelcontextprotocol/client`](https://www.npmjs.com/package/@modelcontextprotocol/client) and [`jose`](https://www.npmjs.com/package/jose).

## How it works

1. **RFC 9728 Protected Resource Metadata (`src/app.ts`):**
   - Serves `/.well-known/oauth-protected-resource` (and path-scoped `/.well-known/oauth-protected-resource<path>`) advertising the canonical `resource`, `authorization_servers`, and `scopes_supported`.
   - Unauthenticated calls to `/mcp` fail closed with `401 Unauthorized` and `WWW-Authenticate: Bearer realm="mcp", resource_metadata="...", scope="mcp:tools"`.
2. **Fail-closed JWT verification (`src/oauth-verifier.ts`):**
   - Verifies asymmetric JWT signatures (`ES256`, `RS256`, `EdDSA`) against remote JWKS (`OAUTH_JWKS_URI`) or local JWK sets, plus `iss`, RFC 8707 `aud` (matching canonical `RESOURCE`), `exp`, non-empty `sub`, and required scopes (`403 insufficient_scope` when missing).
   - Maps verified `{sub, clientResource}` directly into `createLanePayments({resolveCaller})`, isolating carts and checkouts per OAuth user `sub` and attributing HTTPS CIMD `client_id` agents via `clientResource`.
3. **Reusable MCP OAuth 2.1 Client (`src/oauth-client.ts` + `src/client.ts`):**
   - Automatically discovers RFC 9728 Protected Resource Metadata and RFC 8414 / OIDC Authorization Server Metadata.
   - Supports **RFC 7591 Dynamic Client Registration**, **HTTPS Client ID Metadata Document (CIMD)** client IDs, and **pre-registered** confidential or public clients.
   - Implements **Authorization Code + PKCE S256** (loopback callback server or programmatic `authorize` hook), **RFC 8707 `resource` binding**, **single-use refresh token rotation**, **`client_credentials`** for M2M agents, and automatic `401` retry.
   - Connects a `@modelcontextprotocol/client` `Client` over Streamable HTTP via `oauthClient.connectMcpClient()`.
4. **Built-in local dev Authorization Server (`src/oauth-dev-server.ts`):**
   - On `localhost` / `127.0.0.1` when `OAUTH_ISSUER` is unset, mounts an in-memory ES256 OAuth 2.1 Authorization Server (`/.well-known/oauth-authorization-server`, `/.well-known/jwks.json`, `/register`, `/authorize`, `/token`) so you can run the complete OAuth 2.1 + Lane Payments flow locally with zero external setup.
   - Refuses to start without `OAUTH_ISSUER` on non-localhost `RESOURCE` URLs.
   - Sandbox-only: refuses to start unless `LANE_CLIENT_SECRET` is a sandbox key (`mcps_test_...`). Before you go live, set `OAUTH_ISSUER` and `OAUTH_JWKS_URI` from your identity provider.

## What this template includes

| File | Purpose |
| --- | --- |
| [`src/oauth-types.ts`](./src/oauth-types.ts) | Shared RFC 9728 / RFC 8414 types, PKCE S256 helpers, `WWW-Authenticate` parser/formatter, and RFC 8707 resource canonicalization |
| [`src/oauth-verifier.ts`](./src/oauth-verifier.ts) | Fail-closed `jose` JWT bearer verifier and HTTP `401` / `403` OAuth request gate |
| [`src/oauth-dev-server.ts`](./src/oauth-dev-server.ts) | In-memory ES256 OAuth 2.1 Authorization Server (RFC 8414, RFC 7591 DCR, PKCE S256, refresh rotation, `client_credentials`) |
| [`src/oauth-client.ts`](./src/oauth-client.ts) | Reusable `OAuthMcpClient` class, discovery helpers, loopback callback listener, and `connectMcpClient()` |
| [`src/app.ts`](./src/app.ts) | `createOAuthPaidServer()` wiring `mcp-use`, OAuth 2.1 gate, `whoami`, fixed-price `run_analysis` (`lane.paidTool`), and metered `start_metered_job` (`lane.tool`) |
| [`src/config.ts`](./src/config.ts) | Startup validation for server and client environment variables |
| [`src/server.ts`](./src/server.ts) | Runnable Node HTTP server entrypoint |
| [`src/client.ts`](./src/client.ts) | Runnable CLI OAuth 2.1 MCP client |
| [`src/oauth.test.ts`](./src/oauth.test.ts) | Zero-network Vitest suite covering discovery, DCR, PKCE, refresh rotation, `client_credentials`, fail-closed verification, and end-to-end AP2 payments |

## Environment variables

Keep secrets in `.env` (ignored by `.gitignore` along with `.env.*` and `.oauth-tokens.json`) or your deployment secret manager. Never commit API keys, client secrets, or tokens.

### Server (`src/server.ts`)

| Variable | Required | Description |
| --- | --- | --- |
| `LANE_CLIENT_ID`, `LANE_CLIENT_SECRET` | Yes | Per-server Lane merchant credentials (`mcpc_...` and `mcps_test_...` or `mcps_live_...`) |
| `RESOURCE` | Deploy | Canonical public HTTPS MCP endpoint URL (defaults to `http://127.0.0.1:${PORT}/mcp`) |
| `PORT` | No | Listening port (default `3001`) |
| `OAUTH_ISSUER` | Production | OAuth 2.1 / OIDC issuer URL (for example `https://auth.getonlane.com` or your IdP); omit on localhost to use the built-in dev AS |
| `OAUTH_JWKS_URI` | No | Optional JWKS endpoint override (defaults to `<OAUTH_ISSUER>/.well-known/jwks.json`) |
| `OAUTH_SCOPES` | No | Space-separated supported scopes (default `mcp:tools mcp:payments`) |
| `OAUTH_DEV_AS` | No | Explicitly enable (`true`) or disable (`false`) the built-in local dev Authorization Server (sandbox keys only) |
| `LANE_WEBHOOK_SECRET` | No | Standard Webhooks secret (`whsec_...`) enabling `POST /webhooks/lane` |

### Client (`src/client.ts`)

| Variable | Required | Description |
| --- | --- | --- |
| `MCP_URL` | No | Target OAuth-protected MCP endpoint (default `http://127.0.0.1:3001/mcp`) |
| `OAUTH_GRANT_TYPE` | No | `authorization_code` (default, PKCE S256) or `client_credentials` |
| `OAUTH_CLIENT_ID` | No | Pre-registered client ID or HTTPS CIMD URL; omit to use RFC 7591 Dynamic Client Registration |
| `OAUTH_CLIENT_SECRET` | M2M | Client secret required for `client_credentials` or confidential clients |
| `OAUTH_SCOPES` | No | Space-separated scopes to request (defaults to the server's `scopes_supported`) |
| `OAUTH_LOGIN_HINT` | No | Optional subject hint for the local dev Authorization Server |

## Run locally

In a shell without exported Lane credentials, run `npx @getonlane/mcp-payments setup --organization "OAuth Demo" --env-file .env.sandbox`
before starting the server. Leave the resulting keys in the ignored `.env.sandbox` and keep
`http://127.0.0.1:3001/mcp` as the resource. For a deployment, use separate
credentials, set `RESOURCE` and `OAUTH_ISSUER`, and add the public HTTPS server address in the Console.

Terminal 1 (start server with built-in local dev OAuth 2.1 AS):

```bash
pnpm install
env -u LANE_CLIENT_ID -u LANE_CLIENT_SECRET PORT=3001 RESOURCE=http://127.0.0.1:3001/mcp node --env-file=.env.sandbox --import tsx src/server.ts
```

Terminal 2 (connect with the OAuth 2.1 CLI client via DCR + PKCE):

```bash
MCP_URL=http://127.0.0.1:3001/mcp pnpm dev:client
```

Run tests and typecheck (zero network calls):

```bash
pnpm test
pnpm typecheck
```
