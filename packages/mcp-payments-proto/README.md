# `@getonlane/mcp-payments-proto`

Protobuf wire definitions and generated Protobuf-ES v2 schemas and service descriptors for the open MCP Payments protocol (`buf.build/lane/mcp-payments`).

This package contains **only** the `.proto` contract and generated serialization/deserialization bindings (`@bufbuild/protobuf`). It exports no client SDK classes, no server engine, no store, and no hand-written runtime logic.

## Packages

| Subpath | Proto package | Contents |
| --- | --- | --- |
| `@getonlane/mcp-payments-proto` | `mcp_payments.*` | Combined re-export of `common/v1`, `processor/v1`, `registry/v1`, and `webhook/v1` |
| `@getonlane/mcp-payments-proto/common/v1` | `mcp_payments.common.v1` | Shared wire messages (`Refusal`, `Caller`, `Actor`, `CartLine`, `SavedCard`, `SigningRequired`) |
| `@getonlane/mcp-payments-proto/processor/v1` | `mcp_payments.processor.v1` | 13 microservice descriptors across `merchant.proto` (8), `payment_processor.proto` (4), and `wallet.proto` (1), plus all request/response schemas |
| `@getonlane/mcp-payments-proto/registry/v1` | `mcp_payments.registry.v1` | `Provider` and `ProviderRegistry` discovery documents |
| `@getonlane/mcp-payments-proto/webhook/v1` | `mcp_payments.webhook.v1` | `WebhookEvent` wire envelope |
| `@getonlane/mcp-payments-proto/opentelemetry/logs/v1` | `opentelemetry.proto.logs.v1` | Standard OTLP logs export schema for payment telemetry |

## Usage

Serialize and deserialize messages directly with `@bufbuild/protobuf`:

```ts
import {create, fromBinary, toBinary} from '@bufbuild/protobuf';
import {CreateSessionRequestSchema} from '@getonlane/mcp-payments-proto/processor/v1';

const bytes = toBinary(
  CreateSessionRequestSchema,
  create(CreateSessionRequestSchema, {
    checkoutId: 'chk_01',
    cartMandateJws: '...',
  }),
);
const decoded = fromBinary(CreateSessionRequestSchema, bytes);
```

Mount Connect RPC handlers in TypeScript using standard `@connectrpc/connect` (`ServiceImpl<typeof Service>`) with zero dependency on `@getonlane/mcp-payments`:

```ts
import type {ConnectRouter, ServiceImpl} from '@connectrpc/connect';
import {ProcessorSessionService} from '@getonlane/mcp-payments-proto/processor/v1';

const sessionHandlers: ServiceImpl<typeof ProcessorSessionService> = {
  /* implement createSession, getSession, closeSession, cancelSession, updateSessionReceipt, listSessionMandates */
};

export function registerRoutes(router: ConnectRouter): void {
  router.service(ProcessorSessionService, sessionHandlers);
}
```

For Go, Python, Rust, or Java servers, run `buf generate` directly against `proto/` or `buf.build/lane/mcp-payments`.
