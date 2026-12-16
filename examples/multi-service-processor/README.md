# Multi-Service Processor Starter Template

Every Connect and gRPC service dispatches on its full protobuf service path:

```text
POST /mcp_payments.processor.v1.<Service>/<Method>
```

Because each service has a unique URL prefix, standard servers and reverse proxies can serve multiple proto services on one machine in two standard ways.

## Option 1: Single-Port Multiplexing (`src/single-port.ts`)

Register every service on one `createConnectRouter` (or one `connectNodeAdapter` in `@connectrpc/connect-node`, one `http.NewServeMux` in `connect-go`, or one `grpc.NewServer()` in Go/Rust/Python). The three processor services and the wallet `CheckoutService` at each `checkout_url` (`/checkouts/<token>/<rpc>`) listen on one port (`:3009`):

```bash
npm install
npm run dev:single
```

## Option 2: Separate Local Processes Behind Caddy or nginx (`src/split-processes.ts`)

Run each security or scaling boundary on its own local port and let Caddy, nginx, or Envoy route by service prefix on `:8080`:

| Path Prefix | Local Upstream | Boundary |
| --- | --- | --- |
| `/checkouts/*` | `127.0.0.1:3011` | The wallet `CheckoutService` at each `checkout_url` |
| `/mcp_payments.processor.v1.CheckoutService/*` | `127.0.0.1:3009` | Session lifecycle & holds |
| `/mcp_payments.processor.v1.BillingService/*` | `127.0.0.1:3009` | Charges & subscriptions |
| `/mcp_payments.processor.v1.DisputeService/*` | `127.0.0.1:3009` | Dispute attribution |

Start the two local services and put Caddy or nginx in front:

```bash
npm run dev:split
caddy run --config ./Caddyfile
```

Or with nginx:

```bash
nginx -c "$PWD/nginx.conf" -g "daemon off;"
```

## Validate with the Conformance CLI

Both topologies expose the exact same external Connect contract and pass the executable conformance suite:

```bash
npm run conformance
```
