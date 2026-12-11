# Multi-Tool Cart & Metered Billing Example

Shows how `lane.tool` and `lane.paidTool` compose on one MCP server without complicating simple paid tools:

1. **Simple fixed-price tool (`quick_quote`)** — one `lane.paidTool({ price: new FixedPrice(...) })` call; auto-authorizes, auto-bills, and auto-closes.
2. **Multi-tool cart -> single checkout (`add_flight` + `add_hotel` -> `checkout_trip`)** — free `lane.tool` handlers emit products onto a shared `cart_id` via `ctx.emitProduct(...)`, and one `lane.paidTool({ cart, autoClose: true })` authorizes the frozen cart, bills every fixed line, and closes with delivery proof.
3. **Authorized budget -> multiple metered tools (`start_research` -> `run_query` -> `finish_research`)** — `lane.paidTool({ cart, budgetCents })` authorizes the budget once, downstream `lane.tool` handlers emit billing events via `ctx.charge(...)` (never opening or freezing a cart), and `finish_research` closes the checkout via `ctx.closeCheckout(...)`.
