# Reference Custom Processor Starter

This example implements the mandate-only payment processor services (`ProcessorSessionService`, `ProcessorBillingService`, `BuyerVaultService`, `ProcessorDisputeService`) and `WalletService` from `mcp_payments.processor.v1` using only `@getonlane/mcp-payments-proto`, `@bufbuild/protobuf`, `@connectrpc/connect`, and `jose`, with zero dependency on the merchant SDK `@getonlane/mcp-payments`.

It requires zero `buf generate` setup, holds zero product catalogs, holds zero session carts, and stores zero merchant `customer_id` CRM bindings. Every checkout transition crosses the wire as a signed AP2 mandate or charge receipt JWS.

## Architecture

| Proto File | Services | Host | Responsibility |
| --- | --- | --- | --- |
| `merchant.proto` | `CartService`, `LineItemService`, `CheckoutService`, `BillingService`, `IdentityService`, `PaymentMethodService`, `DisputeService`, `MandateSigningService` | Merchant or hosted ledger | Registered line items, session carts, checkout ledger, `customer_id <-> buyer_id` CRM bindings |
| `payment_processor.proto` | `ProcessorSessionService`, `ProcessorBillingService`, `BuyerVaultService`, `ProcessorDisputeService` | This server (or split across processes behind Caddy/nginx) | Sessions, holds/captures, charges, subscriptions, PCI-isolated buyer card vault, dispute attribution |
| `wallet.proto` | `WalletService` | This server (or separate wallet process sharing session state) | Checkout inspection, signed `OpenPaymentMandate` acceptance, checkout decline |

See `templates/multi-service-processor/` for running these five services multiplexed on one port or split across separate local processes behind Caddy or nginx.

## What `src/server.ts` implements

- **Transport & headers:** Connect router with bearer API key authentication (`Code.Unauthenticated`) and `mcp-payments-version` validation (`Code.InvalidArgument`).
- **Focused handler groups:** Exports `services.processorSession`, `services.processorBilling`, `services.buyerVault`, `services.processorDispute`, and `services.wallet` separately so each service can mount on one router or on isolated processes.
- **Mandate verification:** Verifies signed `CartMandate`, `OpenPaymentMandate`, `ChargeReceipt`, `OrderConfirmationMandate`, and `DeliveryAttestationMandate` JWSs.
- **Budget & idempotency:** Deduplicates `RecordCharge` and `RecordSubscription` by `idempotency_key` and returns `reauthorizationRequired` when a charge exceeds the approved budget.
- **Dispute attribution:** Extracts `proof_hash` from the signed close or delivery mandate and compares it against `computeProofHash(evidence)` on `ContestDispute`.
- **Tokenized buyer vault:** `BuyerVaultService` stores only tokenized card references keyed by pairwise `buyer_id`, never raw PAN or CVC data.

## Validate with the Conformance CLI

Run the conformance suite against any running server using `provider.json`:

```bash
npx mcp-payments-conformance \
  --provider ./examples/custom-processor/provider.json \
  --api-key "$PROCESSOR_API_KEY"
```

## Non-TypeScript Implementations

For Go, Python, Rust, or Java servers, generate stubs directly from the shipped `proto/` directory or the Buf Schema Registry module `buf.build/lane/mcp-payments` declared in `buf.yaml`.
