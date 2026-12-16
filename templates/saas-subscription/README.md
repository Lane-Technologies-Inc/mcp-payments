# SaaS Subscription (`@getonlane/mcp-payments` template)

An MCP server for Pulseboard Analytics, a fictional web analytics product. `site_overview` is free. `export_report` needs the Pulseboard Pro plan: $15.00 each month until the buyer or the server cancels. The server keeps its own entitlement for each caller and updates it from Lane's `subscription.*` webhooks.

Pattern: **Subscriptions**. The guide explains each call: [Subscriptions](https://docs.getonlane.com/sell/guides/sell-a-subscription).

| Tool | Price | What it does |
| --- | --- | --- |
| `site_overview` | free | Answers the visitors and pageviews of a site for the last 7 days. |
| `export_report` | Pro plan | Exports daily metrics as CSV or JSON; without the plan it answers `subscription_required`. |
| `subscribe` | $15.00 each month | Freezes one recurring line, checks it out, and starts the plan after approval. |
| `subscription_status` | free | Answers the plan, its status, `paid_through` and `access`. |
| `cancel_subscription` | free | Cancels the plan. Access continues until `paid_through`. |

Every value comes from built-in data, so the server runs anywhere with no other API key.

## Run it in sandbox

Sandbox needs only your Lane sandbox credential. No token and no auth server. The checkout link opens only for a
server URL that you add in the Console, so to pay from `localhost`, read [Pay from a local run](#pay-from-a-local-run)
before step 5.

1. **Create a server credential** at `https://console.getonlane.com/keys`. Save `LANE_CLIENT_ID`
   (`mcpc_...`) and `LANE_CLIENT_SECRET` (`mcps_test_...`).
2. **Turn on sandbox payments** in the Console under **Payments**.
3. Install and start the server:

   ```bash
   npm install
   LANE_CLIENT_ID=mcpc_... LANE_CLIENT_SECRET=mcps_test_... npm run dev
   ```

4. Start MCP Inspector with `npx @modelcontextprotocol/inspector`. Choose the Streamable HTTP transport and
   set the URL to `http://localhost:3000/mcp`. Add no header.
5. Call `export_report` with `{"site_id": "demo-shop"}`. It answers `subscription_required`. Call `subscribe` with `{"plan": "pro_monthly"}`, pay on the checkout page with a test card, call `subscribe` again, then call `export_report` again.

### Pay from a local run

The hosted card checkout page refuses checkouts from a server that the Lane Console does not know, and the Console
accepts only a public `https` URL with no port, so it cannot know `localhost`. On `http://localhost:3000/mcp` the paid
tool still answers `payment_required`, but its checkout link shows "Payment link unavailable", and a Lane Wallet
approval answers `merchant_not_ready`. To pay from your machine, give the server a public URL:

1. Start a tunnel that forwards a public `https` URL with no port to `localhost:3000`.
2. Restart the server with `RESOURCE` set to that URL with the `/mcp` path:

   ```bash
   RESOURCE=https://<tunnel host>/mcp LANE_CLIENT_ID=mcpc_... LANE_CLIENT_SECRET=mcps_test_... npm run dev
   ```

3. Add the server URL in the Console as in [Deploy on Manufact](#deploy-on-manufact), with `https://<tunnel host>/mcp`.
   The Console keeps one server address for each credential, so use a separate sandbox credential for the tunnel.
4. Set the MCP Inspector URL to `https://<tunnel host>/mcp`, then call the paid tool again.

### Who the buyer is in sandbox

`src/caller.ts` runs `sandboxOnlyDemoCaller` until you set `callerFromVerifiedToken`. It is not
authentication, and it starts only with a sandbox key (`mcps_test_...`).

- Each MCP session is its own buyer, `demo:<session id>`. `mcp-use` 2.x serves MCP without sessions, so
  `demoSessions()` gives each client that initializes a random `Mcp-Session-Id`, and a 2025-era client
  sends it on every later request.
- A call with no session, such as a 2026-era stateless client, is the shared buyer `demo:guest`.
- Optional: set `DEMO_TOKEN` to a random value of at least 16 characters (`openssl rand -hex 16`) and send
  `Authorization: Bearer <DEMO_TOKEN>`. That caller is the buyer `demo:buyer` in every session, so its
  purchases stay with it across reconnects. A call with another bearer token has no caller.

## Environment variables

| Variable | Needed | What it is |
| --- | --- | --- |
| `LANE_CLIENT_ID` | Always | The `mcpc_` id of your server credential. |
| `LANE_CLIENT_SECRET` | Always | `mcps_test_...` for sandbox, `mcps_live_...` for live. Keep it on the server. |
| `RESOURCE` | Deployed | The public HTTPS URL of the MCP endpoint, for example `https://<your host>/mcp`. Default: `http://localhost:$PORT/mcp`. |
| `PORT` | No | Listener port. Default: `3000`. |
| `HOST` | No | Bind host. Default: `0.0.0.0` when `RESOURCE` is not on localhost, else the loopback interface. |
| `DEMO_TOKEN` | No | Sandbox only: a stable demo buyer (see above). The server does not start with it and a live key. |
| `LANE_WEBHOOK_SECRET` | Live | The `whsec_` secret of the webhook endpoint for `https://<your host>/webhooks/lane` (Console, **Settings**). Optional in sandbox: without it, the server mounts no webhook route. A live server does not start without it. |

## Deploy on Manufact

Manufact, the `mcp-use` cloud, hosts MCP servers. It installs from
`package-lock.json`, builds with `npm run build` (`tsc` into `dist/`) and starts with `npm start`
(`node dist/server.js`). Run `npm install` once to create `package-lock.json`, and commit it.

### From the CLI

1. Log in: `npx @mcp-use/cli login`.
2. Put the credential in a local env file. The CLI does not upload `.env` files, and `.gitignore` keeps
   them out of Git:

   ```bash
   printf 'LANE_CLIENT_ID=mcpc_...\nLANE_CLIENT_SECRET=mcps_test_...\nHOST=0.0.0.0\n' > .env.manufact
   ```

3. Deploy the source of this directory:

   ```bash
   npx @mcp-use/cli deploy --no-github --name saas-subscription \
     --build-command "npm run build" --start-command "npm start" --env-file .env.manufact
   ```

4. Read the URL of the server with `npx @mcp-use/cli servers get saas-subscription --json`. Set `RESOURCE` to that
   URL with the `/mcp` path, then redeploy:

   ```bash
   npx @mcp-use/cli env set RESOURCE=https://<your server host>/mcp --server saas-subscription
   npx @mcp-use/cli deploy --no-github --server saas-subscription
   ```

5. **Add the server URL in the Console.** Open the merchant of your credential from the side menu of the Lane
   Console, enter `https://<your server host>/mcp` in **Server address**, and press **Add address**. The hosted
   card checkout page refuses checkouts from a server that the Console does not know.

To change the secret later, pipe it in so that it stays out of your shell history:
`printf '%s' "$LANE_CLIENT_SECRET" | npx @mcp-use/cli env set LANE_CLIENT_SECRET --sensitive --server saas-subscription`.

### From GitHub

1. Push this directory to a GitHub repository (or use a subdirectory and pass `--root-dir`).
2. Connect the GitHub App with `npx @mcp-use/cli github connect`, then run
   `npx @mcp-use/cli deploy --name saas-subscription --build-command "npm run build" --start-command "npm start"`
   from a clone of that repository. Manufact then builds on each push to the production branch.
3. Set `LANE_CLIENT_ID`, `LANE_CLIENT_SECRET`, `HOST=0.0.0.0` and `RESOURCE` with
   `npx @mcp-use/cli env set ... --server saas-subscription` as above.
4. **Add the server URL in the Console.** Open the merchant of your credential from the side menu of the Lane
   Console, enter `https://<your server host>/mcp` in **Server address**, and press **Add address**. The hosted
   card checkout page refuses checkouts from a server that the Console does not know.

## Go live

Do these before you use a live credential (`mcps_live_...`):

1. **Replace the demo caller.** Set `callerFromVerifiedToken` in `src/caller.ts` to verify the bearer token
   with your authorization server and answer `{sub, clientResource}` from its verified claims, never the
   token. With a live key, the server does not start until you do, and it never accepts a session or
   guest identity. Remove `DEMO_TOKEN`.
2. **Turn on payments** in the Console: connect a payout bank, sign the PCI DSS SAQ A attestation, and
   create a live server credential.
3. Set `RESOURCE` to your public HTTPS MCP URL.

## How it bills

1. `subscribe` calls `ctx.quote('subscription:pro-monthly')`, then
   `freeze({item, price: price.recurring(1500, 'MONTHLY', {expectedCents: 18000}), tool, args, newCheckout: true})`,
   then `checkout()`. The buyer approves $15.00 each month and a budget of $180.00, which is 12 months.
2. The agent calls `subscribe` again after approval. The server calls
   `emitCharge({lineItemId, idempotencyKey})` on the recurring line, which starts the subscription and
   bills the first month, records the entitlement, then calls `close()`. The subscription continues after
   the close.
3. Lane bills each later month on its schedule. When a month does not fit in the approved budget or the
   approval has expired, Lane bills nothing, pauses the subscription and sends `subscription.paused`.
4. `cancel_subscription` calls `cancelSubscription({checkoutId, lineItemId})`. Lane bills no later month
   and sends `subscription.cancelled`.

`subscriptionWebhooks(store)` in `src/tools.ts` maps `subscription.paused`, `subscription.resumed` and
`subscription.cancelled` to the entitlement. Lane can deliver an event more than once and out of order. The
store ignores a pause or a resume older than the last change, and never reopens a cancelled plan.

## Replace the built-in data

`src/analytics.ts` answers deterministic metrics for two built-in sites. Replace it with your analytics store, and `createEntitlementStore` in `src/entitlements.ts` with a durable store keyed by `sub` and by `checkoutId`.

The `src/*.test.ts` files run in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete `src/server.test.ts`, or replace that import, after you
copy the template.
