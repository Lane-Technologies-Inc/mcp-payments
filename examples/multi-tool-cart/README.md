# Billing Session & Tool Wrapper Example

Shows how `lane.paidTool` (simple fixed-price tools) and `lane.tool` (flexible billing sessions) compose on one stateless MCP server:

1. **Fixed-price paid tool (`quick_quote`)** — one `lane.paidTool({ price: 100 })` call; authorizes, bills, wraps the plain string return, and closes with delivery proof.
2. **Staged billing session -> flexible checkout (`add_flight` + `add_hotel` -> `checkout_trip`)** — `lane.tool` handlers emit line items onto the caller's `BillingSession` via `ctx.emitLineItem(...)`, `view_billing_session` inspects status via `ctx.sessionStatus()`, and `checkout_trip` calls `ctx.startBillingSession({ autoClose: true })` to authorize, bill every fixed line item, and close with delivery proof.
