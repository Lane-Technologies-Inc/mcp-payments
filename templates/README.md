# Starter Templates

Seven runnable merchant MCP servers on `mcp-use` 2.x, one for each payment pattern of `@getonlane/mcp-payments`.
Each one sells a realistic product from built-in data, so it runs anywhere with only a Lane sandbox credential, and
each one deploys on Manufact as it is.

| Pattern | Template | Example | Tools |
| --- | --- | --- | --- |
| Fixed price | [`nda-draft/`](./nda-draft/) | Contract draft | `list_templates`, `draft_nda` ($15.00) |
| Meter-based pricing | [`document-translation/`](./document-translation/) | Document translation | `detect_language`, `translate` (by length, one budget), `finish_task` |
| Hold and capture | [`accessibility-audit/`](./accessibility-audit/) | Website accessibility audit | `start_audit` ($25.00 held), `get_audit` |
| Quote-based billing | [`logo-design/`](./logo-design/) | Logo and brand design | `quote_logo`, `start_design`, `deliver_concepts`, `accept_delivery`, `cancel_design` |
| Buy credits | [`image-credits/`](./image-credits/) | Image generation credits | `generate_image`, `credit_balance`, `buy_credits` |
| Multi-tool cart | [`court-reservation/`](./court-reservation/) | Reserve a court | `check_availability`, `add_court`, `add_rental`, `remove_item`, `view_booking`, `checkout_booking` |
| Subscriptions | [`saas-subscription/`](./saas-subscription/) | SaaS subscription | `site_overview`, `export_report` (Pro), `subscribe`, `subscription_status`, `cancel_subscription` |

For auth wiring and payment processors, see [`examples/oauth-client-server/`](../examples/oauth-client-server/) and
[`examples/multi-service-processor/`](../examples/multi-service-processor/).

## Plug-and-play sandbox

Every template has the same `src/caller.ts`. With a sandbox key (`mcps_test_...`) and no `callerFromVerifiedToken`,
the server needs no token: each MCP session is its own demo buyer (`demo:<session id>`), and a call with no session
is the shared buyer `demo:guest`. Optional `DEMO_TOKEN` gives one stable buyer, `demo:buyer`, across sessions. With
any other key, the server does not start until `callerFromVerifiedToken` verifies real tokens, and it never accepts
a session identity.

```bash
cd templates/nda-draft
npm install
npx @getonlane/mcp-payments setup --organization "NDA Draft" --env-file .env.sandbox
env -u LANE_CLIENT_ID -u LANE_CLIENT_SECRET HOST=127.0.0.1 PORT=3000 RESOURCE=http://127.0.0.1:3000/mcp node --env-file=.env.sandbox --import tsx src/server.ts
```

Use Node 22.18 or newer. Follow the setup link and confirm the organization. Skip setup if this
server already has local sandbox keys in its ignored `.env.sandbox`. Connect MCP Inspector to
`http://127.0.0.1:3000/mcp` with no header. Follow the template README to approve a test
checkout and retry the tool. The first Lane call binds the setup credential to the URL's
scheme, hostname and port. Use separate keys for a deployed server.

## Deploy on Manufact

Each template builds with `npm run build` (`tsc` into `dist/`) and starts with `npm start` (`node dist/server.js`)
on Node 22. Its README has the CLI steps (`npx @mcp-use/cli deploy`) and the GitHub steps.

In the Lane monorepo, `.github/workflows/mirror-mcp-payments-templates.yml` runs for each template on every change
to `templates/`. It stages the template as a standalone project, locks its dependencies with
`npm install --package-lock-only`, then runs `npm ci`, `npm run typecheck`, `npm run build` and an MCP `initialize`
against the built server. On `main`, it pushes the staged project (with its lockfile, without tests) to the deploy
repo of the template and restarts its Manufact server. Each step that lacks its repository variable or secret
writes a `::notice::` and does nothing.

### One-time setup

Do these once for each template. The Manufact server slug is the template name, for example `nda-draft`.

1. Create a Lane sandbox server credential for the template in the Console (**Keys**), and turn on sandbox
   payments (**Payments**).
2. Create an empty GitHub repository for the template, for example `<org>/manufact-nda-draft`.
3. Create the Manufact server from that repository: in a clone of it, run
   `npx @mcp-use/cli deploy --name nda-draft --build-command "npm run build" --start-command "npm start"`.
4. Set the server environment:
   `npx @mcp-use/cli env set LANE_CLIENT_ID=mcpc_... HOST=0.0.0.0 RESOURCE=https://<server host>/mcp --server nda-draft`,
   and `printf '%s' "$SECRET" | npx @mcp-use/cli env set LANE_CLIENT_SECRET --sensitive --server nda-draft`.
   For `saas-subscription`, optionally add `LANE_WEBHOOK_SECRET` the same way.
5. Add the server URL in the Console: open the merchant of the credential from the side menu, enter
   `https://<server host>/mcp` in **Server address**, and press **Add address**.
   Add the displayed `lane_verification` field to the JSON at the exact HTTPS URL shown.
   Keep any existing fields, serve the file without redirects and press **Verify address**.
   The address is not registered until this succeeds.
6. In the monorepo settings, set the repository variable for the template to its deploy repo (`owner/name`):
   `MANUFACT_REPO_NDA_DRAFT`, `MANUFACT_REPO_DOCUMENT_TRANSLATION`, `MANUFACT_REPO_ACCESSIBILITY_AUDIT`,
   `MANUFACT_REPO_LOGO_DESIGN`, `MANUFACT_REPO_IMAGE_CREDITS`, `MANUFACT_REPO_COURT_RESERVATION`,
   `MANUFACT_REPO_SAAS_SUBSCRIPTION`.
7. Set the secrets once for all templates: `MANUFACT_TEMPLATES_REPO_PAT` (a token that can push to the seven deploy
   repos) and `MANUFACT_API_KEY` (a Manufact API key that can restart their deployments).

## Tests

Each `src/server.test.ts` runs in the SDK repository against an in-process fake processor
(`fixtures/template-processor.fixture.ts`), and `templates.test.ts` checks that the seven templates share one
`caller.ts`, one `config.ts` and one build. The mirror leaves the tests out of the deploy repos.
