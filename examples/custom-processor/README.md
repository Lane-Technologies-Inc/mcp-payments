# Reference Custom Processor Starter

This example implements the mandate-only payment processor services (`CheckoutService`, `BillingService`, `DisputeService`) of `mcp_payments.processor.v1`, and serves `mcp_payments.wallet.v1.CheckoutService` at the `checkout_url` of each checkout, using only `@getonlane/mcp-payments-proto`, `@bufbuild/protobuf`, `@connectrpc/connect`, and `jose`, with zero dependency on the merchant SDK `@getonlane/mcp-payments`.

It requires zero `buf generate` setup, holds zero product catalogs, holds zero session carts, and stores zero merchant `customer_id` CRM bindings. Every checkout transition crosses the wire as a signed AP2 mandate or charge receipt JWS.

## Architecture

| Proto File | Services | Host | Responsibility |
| --- | --- | --- | --- |
| `merchant.proto` | `QuoteService`, `LineItemService`, `CheckoutService`, `BillingService`, `IdentityService`, `PaymentMethodService`, `DisputeService`, `MandateSigningService` | Merchant or hosted ledger | Registered line items, session carts, checkout ledger, `customer_id <-> buyer_id` CRM bindings |
| `payment_processor.proto` | `CheckoutService`, `BillingService`, `DisputeService` | This server (or split across processes behind Caddy/nginx) | Sessions, holds/captures, charges, subscriptions, dispute attribution |
| `wallet/v1/checkout.proto` | `CheckoutService` | This server, at `<baseUrl>/checkouts/<checkout_id>.<mac>` | The picture of the cart, signed `OpenPaymentMandate` approval, decline with a rejection receipt, revoke |

The `checkout_url` is a capability: no API credential guards it, and a URL that this server did not mint answers `NotFound`. See [`examples/multi-service-processor/`](../multi-service-processor/) for running these services multiplexed on one port or split across separate local processes behind Caddy or nginx.

## What `src/server.ts` implements

- **Transport & headers:** Connect router with bearer API key authentication (`Code.Unauthenticated`) and `mcp-payments-version` validation (`Code.InvalidArgument`).
- **Focused handler groups:** Exports `services.processorSession`, `services.processorBilling`, `services.processorDispute`, and `services.walletCheckout` separately so each service can mount on one router or on isolated processes, and `checkoutUrlOf(checkoutId)`.
- **Mandate verification:** Verifies signed `CartMandate`, `OpenPaymentMandate`, `ChargeReceipt`, `OrderConfirmationMandate`, and `DeliveryAttestationMandate` JWSs.
- **Budget & idempotency:** Deduplicates `RecordCharge` and `RecordSubscription` by `idempotency_key` and returns `reauthorizationRequired` when a charge exceeds the approved budget.
- **Dispute attribution:** Extracts `proof_hash` from the signed close or delivery mandate and compares it against `computeProofHash(evidence)` on `ContestDispute`.
- **Wallet at the checkout URL:** refuses a payment mandate whose issuer the cart does not name in `accepted_wallets` (`wallet_not_accepted`), and signs a rejection receipt on `Decline`.

## Validate with the Conformance CLI

Run the conformance suite against any running server using `provider.json`:

```bash
npx mcp-payments-conformance \
  --provider ./examples/custom-processor/provider.json \
  --header "authorization: Bearer $PROCESSOR_API_KEY"
```

This starter serves only the processor-tier services, which no merchant primitive calls, so it passes the raw
processor-tier checks (`rpcs.processor.*`, `processor.session_round_trip`, `processor.cart_immutability`) and reports the
merchant-primitive checks as `unsupported`. `src/server.test.ts` plays the wallet at the `checkout_url` itself.

## Non-TypeScript Implementations

For Go, Python, Rust, or Java servers, generate stubs directly from the shipped `proto/` directory or the Buf Schema Registry module `buf.build/lane/mcp-payments` declared in `buf.yaml`.
