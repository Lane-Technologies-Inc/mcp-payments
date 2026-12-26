# Logo and Brand Design (`@getonlane/mcp-payments` template)

A design-studio MCP server. It quotes a logo from a brief, holds up to the quote, delivers three SVG concepts with acceptance checks, and bills the final amount only when the buyer accepts the delivery. The final amount is never more than the quote: it includes only the revision rounds that the design used.

Pattern: **Quote-based billing**. The guide explains each call: [Quote-based billing](https://docs.getonlane.com/sell/guides/quote-and-accept).

| Tool | Price | What it does |
| --- | --- | --- |
| `quote_logo` | free | Answers `quote_cents`, the acceptance `criteria` and the 2 included revision rounds for a brief. |
| `start_design` | up to the quote, held | Freezes a variable line capped at the quote and checks it out. |
| `deliver_concepts` | free | Delivers three SVG concepts and the other deliverables, with the result of each check. A call after a failed check is a revision round. |
| `accept_delivery` | the final amount | Bills and closes when every check passes; else answers `revise` with the failed criteria. |
| `cancel_design` | free | Cancels the checkout and releases the hold. |

Every value comes from built-in data, so the server runs anywhere with no other API key.

## Run it in sandbox

1. Use a fresh shell without exported Lane credentials. Run `npm install` with Node 22.18 or newer.
2. If you already have a local sandbox pair for this server in the ignored `.env.sandbox`, skip setup.
   Otherwise run `npx @getonlane/mcp-payments setup --organization "logo-design" --env-file .env.sandbox`.
   Follow the link, choose or create your organization and confirm. Leave the command running
   until it saves the sandbox credentials. Never paste secrets into chat or commit them.
3. Use only setup-generated sandbox keys. Start the server on loopback.

   ```bash
   env -u LANE_CLIENT_ID -u LANE_CLIENT_SECRET HOST=127.0.0.1 PORT=3000 RESOURCE=http://127.0.0.1:3000/mcp node --env-file=.env.sandbox --import tsx src/server.ts
   ```

4. Start MCP Inspector with `npx @modelcontextprotocol/inspector`. Choose the Streamable HTTP transport and
   set the URL to `http://127.0.0.1:3000/mcp`. Add no header.
5. Call `quote_logo` with `{"business_name": "Juniper Tea", "style": "minimal", "deliverables": ["logo", "palette"]}`, then `start_design` with a `design_id` and the same brief. The result is `payment_required`. Pay on that page with a test card, call `start_design` again, then `deliver_concepts` and `accept_delivery`. A long name, such as "The Juniper and Sage Tea Company", fails the first check and shows a revision round.

The first Lane request with a setup credential binds it to the scheme, hostname and port
of the MCP URL. If you see `host_mismatch`, restore the original URL or set up a separate
sandbox credential in another ignored file. If checkout stays unavailable, check sandbox
activation in the Console under **Payments**. Use only [sandbox test data](https://docs.getonlane.com/sell/get-paid/testing).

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

Use a separate server credential for the deployed HTTPS address. Keep the local pair on your machine.

Manufact, the `mcp-use` cloud, hosts MCP servers. It installs from
`package-lock.json`, builds with `npm run build` (`tsc` into `dist/`) and starts with `npm start`
(`node dist/server.js`). Run `npm install` once to create `package-lock.json`, and commit it.

### From the CLI

1. Log in: `npx @mcp-use/cli login`.
2. Put the credential in a local env file. The CLI does not upload `.env` files, and `.gitignore` keeps
   them out of Git. Create `.env.manufact` in your editor, so the secret stays out of your shell history:

   ```bash .env.manufact
   LANE_CLIENT_ID=mcpc_...
   LANE_CLIENT_SECRET=mcps_test_...
   HOST=0.0.0.0
   ```

3. Deploy the source of this directory:

   ```bash
   npx @mcp-use/cli deploy --no-github --name logo-design \
     --build-command "npm run build" --start-command "npm start" --env-file .env.manufact
   ```

4. Read the URL of the server with `npx @mcp-use/cli servers get logo-design --json`. Set `RESOURCE` to that
   URL with the `/mcp` path, then redeploy:

   ```bash
   npx @mcp-use/cli env set RESOURCE=https://<your server host>/mcp --server logo-design
   npx @mcp-use/cli deploy --no-github --server logo-design
   ```

5. **Add the server URL in the Console.** Open the merchant of your credential from the side menu of the Lane
   Console, enter `https://<your server host>/mcp` in **Server address**, and press **Add address**.
   Add the displayed `lane_verification` field to the JSON at the exact HTTPS URL shown.
   Keep any existing fields, serve the file without redirects and press **Verify address**.
   The address is not registered until this succeeds.

To set or change the secret, paste it at the silent prompt so that it stays out of your shell history:

```bash
read -rs LANE_CLIENT_SECRET
printf '%s' "$LANE_CLIENT_SECRET" | npx @mcp-use/cli env set LANE_CLIENT_SECRET --sensitive --server logo-design
unset LANE_CLIENT_SECRET
```

### From GitHub

1. Push this directory to a GitHub repository (or use a subdirectory and pass `--root-dir`).
2. Connect the GitHub App with `npx @mcp-use/cli github connect`, then run
   `npx @mcp-use/cli deploy --name logo-design --build-command "npm run build" --start-command "npm start"`
   from a clone of that repository. Manufact then builds on each push to the production branch.
3. Set `LANE_CLIENT_ID`, `HOST=0.0.0.0` and `RESOURCE` with
   `npx @mcp-use/cli env set ... --server logo-design`. Pipe `LANE_CLIENT_SECRET` in with the `--sensitive`
   command above, never as an argument.
4. **Add the server URL in the Console.** Open the merchant of your credential from the side menu of the Lane
   Console, enter `https://<your server host>/mcp` in **Server address**, and press **Add address**.
   Add the displayed `lane_verification` field to the JSON at the exact HTTPS URL shown.
   Keep any existing fields, serve the file without redirects and press **Verify address**.
   The address is not registered until this succeeds.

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

1. `quote_logo` computes the quote from the brief: each deliverable at its price, plus two revision rounds
   of $20.00. `start_design` computes it again from the same brief. The server never takes an amount from
   the agent.
2. `start_design` calls `ctx.quote('design:<design_id>')`, then
   `freeze({item, price: price.variable(terms, {maxCentsPerCharge: quote}), maximumTotalCents: quote, tool, args})`,
   then `checkout()`. Set `maximumTotalCents`: a variable line expects 0 cents, and Lane sets the maximum
   to the expected total when you send none.
3. `deliver_concepts` renders the concepts and records the delivery with its checks and its amount. The
   book refuses an amount below 1 cent or above the quote, and a round after the included revisions.
4. `accept_delivery` answers `revise` with the failed criteria and bills nothing when a check fails. When
   every check passes, it re-attaches with `lane.fromContext(ctx).quote('design:<design_id>')`, calls
   `emitCharge({lineItemId, amountCents, idempotencyKey})`, then `close({proofHash})` with the proof hash
   of the delivered files.
5. `cancel_design` calls `cancel()` on the same quote handle. It works before and after approval. After
   acceptance, Lane refuses it with `checkout_closed`.

## Replace the built-in data

`src/studio.ts` renders placeholder SVG concepts in code and checks them. Replace `renderConcepts` with your designers or your generator, and `createDesignBook` in `src/designs.ts` with a durable store.

The `src/*.test.ts` files run in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete `src/server.test.ts`, or replace that import, after you
copy the template.
