# Website Accessibility Audit (`@getonlane/mcp-payments` template)

An MCP server that sells a WCAG 2.2 accessibility audit of a website. The buyer approves $25.00 before the audit starts, and Lane holds the money. The server bills the hold and closes the checkout when the report is ready. When the audit fails, the server cancels the checkout and Lane releases the hold.

Pattern: **Hold and capture**. The guide explains each call: [Hold and capture](https://docs.getonlane.com/sell/guides/bill-a-background-job).

| Tool | Price | What it does |
| --- | --- | --- |
| `start_audit` | $25.00, held | Freezes a fixed line, checks it out, and queues the audit after approval. Answers a `job_id`. |
| `get_audit` | free | Polls the job. The audit completes after 3 polls; on `completed` it bills and closes, on `failed` it cancels. |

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
5. Call `start_audit` with `{"url": "https://harborview-bakery.example/"}`. The result is `payment_required` with a checkout link. Pay on that page with a test card, call `start_audit` again with the same `url`, then call `get_audit` with the `job_id` until it answers `delivered`. To see a released hold, audit `https://unknown-site.example/`.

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
   npx @mcp-use/cli deploy --no-github --name accessibility-audit \
     --build-command "npm run build" --start-command "npm start" --env-file .env.manufact
   ```

4. Read the URL of the server with `npx @mcp-use/cli servers get accessibility-audit --json`. Set `RESOURCE` to that
   URL with the `/mcp` path, then redeploy:

   ```bash
   npx @mcp-use/cli env set RESOURCE=https://<your server host>/mcp --server accessibility-audit
   npx @mcp-use/cli deploy --no-github --server accessibility-audit
   ```

5. **Add the server URL in the Console.** Open the merchant of your credential from the side menu of the Lane
   Console, enter `https://<your server host>/mcp` in **Server address**, and press **Add address**. The hosted
   card checkout page refuses checkouts from a server that the Console does not know.

To change the secret later, pipe it in so that it stays out of your shell history:
`printf '%s' "$LANE_CLIENT_SECRET" | npx @mcp-use/cli env set LANE_CLIENT_SECRET --sensitive --server accessibility-audit`.

### From GitHub

1. Push this directory to a GitHub repository (or use a subdirectory and pass `--root-dir`).
2. Connect the GitHub App with `npx @mcp-use/cli github connect`, then run
   `npx @mcp-use/cli deploy --name accessibility-audit --build-command "npm run build" --start-command "npm start"`
   from a clone of that repository. Manufact then builds on each push to the production branch.
3. Set `LANE_CLIENT_ID`, `LANE_CLIENT_SECRET`, `HOST=0.0.0.0` and `RESOURCE` with
   `npx @mcp-use/cli env set ... --server accessibility-audit` as above.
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

1. `start_audit` calls `ctx.quote('audit:<site origin>')`, then
   `freeze({item, price: 2500, tool, args, newCheckout: true})`, then `checkout()`. Until the buyer
   approves, the tool answers `payment_required` and queues nothing.
2. The agent calls `start_audit` again after approval. The checkout is now authorized. The server queues
   one job for that checkout and answers its `job_id`. A repeat answers the same job.
3. `get_audit` advances the job one step for each poll. On `completed` it calls
   `emitCharge({checkoutId, lineItemId, idempotencyKey})`, then
   `close({checkoutId, orderId, proofHash: computeProofHash(report)})`. On `failed` it calls
   `cancel({checkoutId, reason})`.
4. After a delivered audit, `newCheckout: true` makes the next audit of the same site a new purchase.

`get_audit` settles with `lane.fromContext(ctx)`, so Lane checks that the caller owns the checkout. A
background worker can settle the same job with `settleAudit(lane.asMerchant(), jobs, job)`. The merchant
client skips the owner check, so use it only in trusted code.

## Replace the built-in data

`src/audit.ts` audits three built-in demo sites (`harborview-bakery.example`, `cedar-dental.example`, `northwind-outfitters.example`) with six WCAG rules. Replace `auditSite` with your crawler and rule engine, and `createAuditQueue` in `src/jobs.ts` with a durable queue that stores the `checkoutId` of each job.

The `src/*.test.ts` files run in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete `src/server.test.ts`, or replace that import, after you
copy the template.
