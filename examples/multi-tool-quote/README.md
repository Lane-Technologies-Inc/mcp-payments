# Quote & Tool Wrapper Example

Shows how `lane.paidTool` (simple fixed-price tools) and `lane.tool` (flexible quotes) compose on one stateless MCP server:

1. **Fixed-price paid tool (`quick_quote`)** — one `lane.paidTool({ price: 100 })` call; authorizes, bills, wraps the plain string return, and closes with delivery proof.
2. **Quote across tools (`add_flight` + `add_hotel` -> `checkout_trip`)** — `add_flight` and `add_hotel` add lines to the caller's quote with `lane.fromContext(extra).quote(id).add(...)`, `view_quote` reads it with `quote(id).status()`, and `checkout_trip` calls `quote.freeze({tool, args})`, then `quote.checkout()`, bills each fixed line with `emitCharge` and closes with `withReceipt`. Until the buyer approves, `checkout()` throws `PaymentNotAdmitted`, and the tool returns `err.result`.
