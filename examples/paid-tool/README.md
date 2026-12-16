# Paid Tool Example (`@getonlane/mcp-payments`)

Reference paid-tool MCP server with **zero catalog upload and zero framework adapters**. `generate_report`, `book_seat` and `send_printed_brief` sell a fixed price per call through `lane.paidTool`, so their handlers hold no payment code; `send_printed_brief` reads the buyer fields that its line item requires. `screen_tickers` bills 25 cents per ticker through `lane.tool`: it calls `ctx.quote(id).freeze(...)`, then `checkout()`, and charges each ticker with `ctx.chargeStep`.

Set `LANE_CLIENT_ID` (`mcpc_...`) and `LANE_CLIENT_SECRET` (`mcps_test_...`) to a Lane sandbox server credential, then run `pnpm dev` from the package directory.

The demo server runs at `http://127.0.0.1:3000/mcp`, so its paid tools answer `payment_required`, but their checkout link answers 404. The hosted card checkout page refuses checkouts from a server that the Lane Console does not know, and the Console accepts only a public `https` URL with no port. To pay at the checkout link, start from a template in [`templates/`](../../templates/) and follow its Console step.

Set `LANE_WEBHOOK_SECRET` to the signing secret of your webhook endpoint to answer Lane webhooks at `POST /webhooks/lane`. The server answers a `dispute.evidence_requested` event with the report that it delivered for the checkout.
