# Image Generation Credits (`@getonlane/mcp-payments` template)

An image-generation MCP server that keeps its own credit balance for each caller. `generate_image` spends credits by image size. When the balance is short, it answers a normal result that tells the agent to call `buy_credits`, a fixed-price paid tool.

Pattern: **Buy credits**. The guide explains each call: [Buy credits](https://docs.getonlane.com/sell/guides/sell-credit-packs).

| Tool | Price | What it does |
| --- | --- | --- |
| `generate_image` | 4, 10 or 15 credits by size | Spends credits and answers the image, or answers `insufficient_credits` with the packs. |
| `credit_balance` | free | Answers the balance and the credit price of each size. |
| `buy_credits` | $5.00 for 100 credits, $20.00 for 500 | Adds the pack to the balance of the paying caller. |

Every value comes from built-in data, so the server runs anywhere with no other API key.

## Run it in sandbox

1. Use a fresh shell without exported Lane credentials. Run `npm install` with Node 22.18 or newer.
2. If you already have a local sandbox pair for this server in the ignored `.env.sandbox`, skip setup.
   Otherwise run `npx @getonlane/mcp-payments setup --organization "image-credits" --env-file .env.sandbox`.
   Follow the link, choose or create your organization and confirm. Leave the command running
   until it saves the sandbox credentials. Never paste secrets into chat or commit them.
3. Use only setup-generated sandbox keys. Start the server on loopback.

   ```bash
   env -u LANE_CLIENT_ID -u LANE_CLIENT_SECRET HOST=127.0.0.1 PORT=3000 RESOURCE=http://127.0.0.1:3000/mcp node --env-file=.env.sandbox --import tsx src/server.ts
   ```

4. Start MCP Inspector with `npx @modelcontextprotocol/inspector`. Choose the Streamable HTTP transport and
   set the URL to `http://127.0.0.1:3000/mcp`. Add no header.
5. Call `generate_image` with `{"prompt": "a lighthouse at dusk, watercolor", "size": "1024x1024"}`. It answers `insufficient_credits`. Call `buy_credits` with `{"pack": "starter", "purchase_id": "p1"}`, pay on the checkout page with a test card, call `buy_credits` again with the same arguments, then call `generate_image` again.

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
   npx @mcp-use/cli deploy --no-github --name image-credits \
     --build-command "npm run build" --start-command "npm start" --env-file .env.manufact
   ```

4. Read the URL of the server with `npx @mcp-use/cli servers get image-credits --json`. Set `RESOURCE` to that
   URL with the `/mcp` path, then redeploy:

   ```bash
   npx @mcp-use/cli env set RESOURCE=https://<your server host>/mcp --server image-credits
   npx @mcp-use/cli deploy --no-github --server image-credits
   ```

5. **Add the server URL in the Console.** Open the merchant of your credential from the side menu of the Lane
   Console, enter `https://<your server host>/mcp` in **Server address**, and press **Add address**.
   Add the displayed `lane_verification` field to the JSON at the exact HTTPS URL shown.
   Keep any existing fields, serve the file without redirects and press **Verify address**.
   The address is not registered until this succeeds.

To set or change the secret, paste it at the silent prompt so that it stays out of your shell history:

```bash
read -rs LANE_CLIENT_SECRET
printf '%s' "$LANE_CLIENT_SECRET" | npx @mcp-use/cli env set LANE_CLIENT_SECRET --sensitive --server image-credits
unset LANE_CLIENT_SECRET
```

### From GitHub

1. Push this directory to a GitHub repository (or use a subdirectory and pass `--root-dir`).
2. Connect the GitHub App with `npx @mcp-use/cli github connect`, then run
   `npx @mcp-use/cli deploy --name image-credits --build-command "npm run build" --start-command "npm start"`
   from a clone of that repository. Manufact then builds on each push to the production branch.
3. Set `LANE_CLIENT_ID`, `HOST=0.0.0.0` and `RESOURCE` with
   `npx @mcp-use/cli env set ... --server image-credits`. Pipe `LANE_CLIENT_SECRET` in with the `--sensitive`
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

1. `buy_credits` is a fixed `lane.paidTool`. The first call answers `payment_required` and runs no
   handler. After approval, the retry runs the handler, and the wrapper bills the line and closes the
   checkout with the proof hash of the output.
2. The handler adds the credits to `paid.caller.sub`, keyed by `paid.checkoutId`, so one checkout grants
   its credits once.
3. The quote id of a fixed paid tool is `buy_credits:<sha256 of the arguments>`. The `purchase_id`
   argument makes two purchases of one pack two carts. Send the same `purchase_id` only on the retry
   after approval.
4. `generate_image` spends the credits of the size. When the balance is short, it answers
   `insufficient_credits` with `next_step` and the packs. It opens no checkout.

## Replace the built-in data

`src/images.ts` renders a deterministic placeholder SVG from the prompt. Replace `renderImage` with your image model, and `createCreditLedger` in `src/credits.ts` with a durable store that grants each purchase key once and spends with one atomic check.

The `src/*.test.ts` files run in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete `src/server.test.ts`, or replace that import, after you
copy the template.
