# Paid Tool Example (`@getonlane/mcp-payments`)

Reference paid-tool MCP server with **zero catalog upload and zero framework adapters**. `generate_report` and `book_seat` sell a fixed price per call, and `screen_tickers` bills 25 cents per ticker to a session cart, all through `lane.paidTool`, so their handlers hold no payment code. `send_printed_brief` keeps the explicit `requirePayment` guard.

Set `LANE_CLIENT_ID` (`mcpc_...`) and `LANE_CLIENT_SECRET` (`mcps_test_...`) to a Lane sandbox server credential, then run `pnpm dev` from the package directory.

Set `LANE_WEBHOOK_SECRET` to the signing secret of your webhook endpoint to answer Lane webhooks at `POST /webhooks/lane`. The server answers a `dispute.evidence_requested` event with the report that it delivered for the checkout.
