# Paid Tool Example (`@getonlane/mcp-payments`)

Reference paid-tool MCP server with **zero catalog upload and zero framework adapters**. `generate_report`, `book_seat` and `send_printed_brief` sell a fixed price per call through `lane.paidTool`, so their handlers hold no payment code; `send_printed_brief` reads the buyer fields that its line item requires. `screen_tickers` bills 25 cents per ticker through `lane.tool`: it calls `ctx.quote(id).freeze(...)`, then `checkout()`, and charges each ticker with `ctx.chargeStep`.

Use a fresh shell without exported Lane credentials. From the package directory, check that Git ignores `.env.sandbox`. Run
`npx @getonlane/mcp-payments setup --organization "Reports" --env-file .env.sandbox` and confirm the organization.
Use only that setup-generated pair. Start with
`env -u LANE_CLIENT_ID -u LANE_CLIENT_SECRET HOST=127.0.0.1 PORT=3000 node --env-file=.env.sandbox examples/paid-tool/run-dev.mjs`. The first Lane call
binds this sandbox pair to the origin of `http://127.0.0.1:3000/mcp`.
Use only [sandbox test data](https://docs.getonlane.com/sell/get-paid/testing).

Set `LANE_WEBHOOK_SECRET` to the signing secret of your webhook endpoint to answer Lane webhooks at `POST /webhooks/lane`. The server answers a `dispute.evidence_requested` event with the report that it delivered for the checkout.
