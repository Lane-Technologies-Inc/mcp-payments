# Document Translation (`@getonlane/mcp-payments` template)

A translation MCP server. The buyer approves one $5.00 translation budget, and each `translate` call bills by the length of its text, from that budget, after the translation succeeds.

Pattern: **Meter-based pricing**. The guide explains each call: [Meter-based pricing](https://docs.getonlane.com/sell/guides/charge-for-usage).

| Tool | Price | What it does |
| --- | --- | --- |
| `detect_language` | free | Detects the language of a text (English, Spanish, French or German). |
| `translate` | $0.10 per 100 words, at least $0.01, at most $0.50 per call | Translates English text into Spanish, French or German, up to 500 words per call. |
| `finish_task` | free | Closes the budget with `lane.release(caller)`. Lane releases what was not spent. |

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
5. Call `translate` with `{"text": "Thank you for your order. Your package will arrive tomorrow.", "target_language": "es"}`. The result is `payment_required` for the $5.00 budget. Pay on that page with a test card, call `translate` again, then call `finish_task` when you are done.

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
   npx @mcp-use/cli deploy --no-github --name document-translation \
     --build-command "npm run build" --start-command "npm start" --env-file .env.manufact
   ```

4. Read the URL of the server with `npx @mcp-use/cli servers get document-translation --json`. Set `RESOURCE` to that
   URL with the `/mcp` path, then redeploy:

   ```bash
   npx @mcp-use/cli env set RESOURCE=https://<your server host>/mcp --server document-translation
   npx @mcp-use/cli deploy --no-github --server document-translation
   ```

5. **Add the server URL in the Console.** Open the merchant of your credential from the side menu of the Lane
   Console, enter `https://<your server host>/mcp` in **Server address**, and press **Add address**. The hosted
   card checkout page refuses checkouts from a server that the Console does not know.

To change the secret later, pipe it in so that it stays out of your shell history:
`printf '%s' "$LANE_CLIENT_SECRET" | npx @mcp-use/cli env set LANE_CLIENT_SECRET --sensitive --server document-translation`.

### From GitHub

1. Push this directory to a GitHub repository (or use a subdirectory and pass `--root-dir`).
2. Connect the GitHub App with `npx @mcp-use/cli github connect`, then run
   `npx @mcp-use/cli deploy --name document-translation --build-command "npm run build" --start-command "npm start"`
   from a clone of that repository. Manufact then builds on each push to the production branch.
3. Set `LANE_CLIENT_ID`, `LANE_CLIENT_SECRET`, `HOST=0.0.0.0` and `RESOURCE` with
   `npx @mcp-use/cli env set ... --server document-translation` as above.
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

1. `createLanePayments({variableBudget: {name: 'translation', maximumTotalCents: 500}})` gives every
   variable paid tool one cart per caller, quote id `paid@translation`. The first call answers
   `payment_required` for $5.00 and runs no handler.
2. `translate` is `price.variable` with `maxCentsPerCharge: 50`. The handler counts the words and calls
   `call.charge({cents})`: one cent for each 10 words, rounded, at least 1 cent. A text over 500 words is
   refused before any charge.
3. The handler calls `call.evidence(computeProofHash(translatedText))`, so the charge carries a hash of
   the translation that the agent received.
4. A call that the rest of the budget cannot cover answers `reauthorization_required` before the handler
   runs. `finish_task` closes the budget, and the next call asks for a new approval.

The `mcp-use` request context has no MCP request id. The default `resolveCallId` then answers no id, so
each call bills under a new key and a retried call bills again. To dedupe retries, set `resolveCallId` to
an id that the client repeats on a retry.

## Replace the built-in data

`src/translate.ts` translates with a small built-in English glossary, word by word, and keeps every word it has no entry for. Replace `translateText` and `detectLanguage` with your translation model.

The `src/*.test.ts` files run in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`). Delete `src/server.test.ts`, or replace that import, after you
copy the template.
