# `mcp-use` Paid Tool Example (`@getonlane/mcp-payments`)

Reference paid-tool MCP server on [`mcp-use`](https://www.npmjs.com/package/mcp-use) with `createLanePayments` and a fixed-price `lane.paidTool`. The wrapper binds the tool contract hash, freezes one cart per call, bills the line before the handler runs, and closes the checkout after the handler succeeds. It needs no catalog upload and no framework adapter.
