# Wallet & Payment Processor Registry

`@getonlane/mcp-payments` works with any payment processor or buyer wallet that implements the open `mcp_payments.merchant.v1` and `mcp_payments.processor.v1` Connect contract, serves `mcp_payments.wallet.v1.CheckoutService` at each `checkout_url`, and follows the AP2 mandate verification rules.

A provider needs **no row in this file** and **no SDK release** to work. Merchants pass any `mcp_payments.registry.v1.Provider` JSON document at runtime via `defineProvider(json)`. This registry tracks built-in providers (`packages/mcp-payments/src/providers.json`), reference test implementations, and community-listed wallets and payment processors.

## Payment Processors (`ROLE_PROCESSOR`)

| Provider ID | Display Name | Base URL | Hosted Checkout | Protocol & Version | Auth Scheme | Keys (Issuer / JWKS) | Services | Status | Maintainer |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `lane` | Lane Pay | `https://pay.getonlane.com` | `https://checkout.getonlane.com/ap2` | Connect (`2026-12-08`) | `AUTH_SCHEME_BASIC` | Issuer: `https://pay.getonlane.com/.well-known/lane-processor.json`<br>JWKS: `https://pay.getonlane.com/.well-known/jwks.json`<br>Merchant JWKS: `https://id.getonlane.com/merchants/{merchant_id}/.well-known/jwks.json` | `QuoteService`, `LineItemService` (built-in manifest in `providers.json`; hosted checkout & billing active on Lane) | Built-in (`LANE_PROCESSOR`) | Lane |
| `acme-processor` | Acme Reference Payment Processor | `https://pay.acme-processor.example` (local template) | `https://pay.acme-processor.example/approve` | Connect (`2026-12-08`) | `AUTH_SCHEME_BEARER_API_KEY` | Example keys in [`examples/custom-processor/provider.json`](./examples/custom-processor/provider.json) | `CheckoutService`, `BillingService`, `DisputeService` (wallet `CheckoutService` at each `checkout_url`) | Example starter | Lane |
| `reference` | Reference In-Memory Processor | Local in-process | In-memory | Connect (`2026-12-08`) | `AUTH_SCHEME_BEARER_API_KEY` | Ephemeral test keys | All 11 services (the 7 merchant services, the 3 processor services and the wallet `CheckoutService`) | Conformance & test harness | Lane |

## Wallets (`ROLE_WALLET`)

| Provider ID | Display Name | Approval MCP Tool | Protocol & Auth | Keys (Issuer / JWKS) | Status | Maintainer |
| --- | --- | --- | --- | --- | --- | --- |
| `lane` | Lane Wallet | `lane_wallet.approve_checkout` | Connect (`2026-12-08`) / `AUTH_SCHEME_BASIC` | Issuer: `https://id.getonlane.com`<br>JWKS: `https://id.getonlane.com/.well-known/jwks.json` | Built-in (`LANE_WALLET`) | Lane |
| `reference` | Reference Test Wallet | `reference_wallet.approve_checkout` | Connect (`2026-12-08`) / `AUTH_SCHEME_BEARER_API_KEY` | Ephemeral test keys | Conformance & test harness | Lane |

The approval MCP tool reads `<connection>.<tool>`. An agent client shows a tool under its own prefix for the connection (for example `mcp__lane__approve_checkout`), and the Claude API allows no `.` in a tool name, so the agent calls the tool by its name on the wallet connection. For `lane_wallet.approve_checkout`, that is the `approve_checkout` tool of the Lane MCP.

## Using any processor or wallet at runtime

Load any provider's published JSON entry with `defineProvider` and pass it to `createLanePayments`. The SDK validates every field and fetches nothing on its own.

```ts
import {createLanePayments} from '@getonlane/mcp-payments';
import {defineProvider, HOSTED_CARD_CHECKOUT} from '@getonlane/mcp-payments/providers';
import acmePay from './acme-pay.provider.json' with {type: 'json'};
import acmeWallet from './acme-wallet.provider.json' with {type: 'json'};

export const lane = createLanePayments({
  provider: defineProvider(acmePay),
  supportedPaymentMethods: [defineProvider(acmeWallet), HOSTED_CARD_CHECKOUT],
  headers: {authorization: `Bearer ${process.env.ACME_PAY_API_KEY!}`},
  resource: new URL('https://shop.example/mcp'),
  resolveCaller: (extra) => callerFromAuth(extra),
});
```

### Authentication & custom headers

Pass `clientId` and `clientSecret` (sets `authorization: Basic base64(clientId:clientSecret)`, or set `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET` in your environment so `createLanePayments` loads them automatically) and/or `headers` (a static header object or a sync/async function `(ctx) => headers` receiving `{service, method, path, body}`). The SDK enforces no rigid auth union against `provider.authScheme`, so any provider authentication or routing header works out of the box:

| Provider `authScheme` | SDK `createLanePayments` config | Wire format |
| --- | --- | --- |
| `AUTH_SCHEME_BASIC` | `clientId` + `clientSecret` (or `LANE_CLIENT_ID` + `LANE_CLIENT_SECRET` env vars) | `authorization: Basic <base64(clientId:clientSecret)>` |
| `AUTH_SCHEME_BEARER_API_KEY` | `headers: {authorization: \`Bearer \${process.env.API_KEY!}\`}` | `authorization: Bearer <apiKey>` |
| `AUTH_SCHEME_API_KEY_HEADER` | `headers: {'x-api-key': process.env.API_KEY!}` | Custom header (`x-api-key` or provider header) |
| `AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS` | `headers: async () => ({authorization: \`Bearer \${await getToken()}\`})` | Rotating Bearer token per request |
| `AUTH_SCHEME_HMAC_SHA256` | `headers: ({path, body}) => signRequest(path, body)` | Signed timestamp, RPC path, and protobuf body digest |
| `AUTH_SCHEME_MTLS` / `AUTH_SCHEME_NONE` | Omit credentials and `headers` (or pass custom `fetchImpl`) | TLS client cert or unauthenticated local mesh |

## Service domains

Processors list the Connect services they serve in `processor.services`. Source `.proto` definitions, `buf.yaml`, `buf.gen.yaml`, and generated descriptors live in `@getonlane/mcp-payments-proto`:

| Domain | Proto file | Services |
| --- | --- | --- |
| Merchant host (`mcp_payments.merchant.v1`) | `merchant/v1/merchant.proto` | `QuoteService`, `LineItemService`, `CheckoutService`, `BillingService`, `IdentityService`, `DisputeService`, `MandateSigningService` |
| Payment processor (`mcp_payments.processor.v1`) | `processor/v1/payment_processor.proto` | `CheckoutService`, `BillingService`, `DisputeService` |
| Wallet (`mcp_payments.wallet.v1`, served at each `checkout_url`, not listed in `processor.services`) | `wallet/v1/checkout.proto` | `CheckoutService` (`GetCheckout`, `SubmitApproval`, `Decline`, `Revoke`) |

## Listing your wallet or payment processor

To list a wallet or payment processor in this registry, open a pull request to this repository with the following:

1. **Prepare a valid `mcp_payments.registry.v1.Provider` JSON document.**

   **Payment processor example:**
   ```json
   {
     "id": "acme-pay",
     "displayName": "Acme Pay",
     "role": "ROLE_PROCESSOR",
     "baseUrl": "https://pay.acme.example",
     "protocol": "PROTOCOL_CONNECT",
     "authScheme": "AUTH_SCHEME_BEARER_API_KEY",
     "apiVersion": "2026-12-08",
     "apiVersionHeader": "mcp-payments-version",
     "keys": {
       "issuer": "https://pay.acme.example/.well-known/processor.json",
       "jwksUrl": "https://pay.acme.example/.well-known/jwks.json"
     },
     "processor": {
       "hostedCheckoutUrl": "https://checkout.acme.example/ap2",
       "services": [
         "mcp_payments.processor.v1.CheckoutService",
         "mcp_payments.processor.v1.BillingService",
         "mcp_payments.processor.v1.DisputeService"
       ]
     }
   }
   ```

   **Wallet example:**
   ```json
   {
     "id": "acme-wallet",
     "displayName": "Acme Wallet",
     "role": "ROLE_WALLET",
     "protocol": "PROTOCOL_CONNECT",
     "authScheme": "AUTH_SCHEME_BEARER_API_KEY",
     "apiVersion": "2026-12-08",
     "apiVersionHeader": "mcp-payments-version",
     "keys": {
       "issuer": "https://id.acme.example",
       "jwksUrl": "https://id.acme.example/.well-known/jwks.json"
     },
     "wallet": {
       "approvalMcpTool": "acme_wallet.approve_checkout"
     }
   }
   ```

2. **Verify schema validity:** Ensure `defineProvider(entry)` succeeds with no unknown fields, a lower-case `id`, `https://` URLs (no embedded credentials), `apiVersion: "2026-12-08"`, `PROTOCOL_CONNECT`, and a reachable JWKS endpoint.
3. **Run conformance checks (processors):** Validate every declared service and attach the passing output to your pull request:
   ```sh
   npx mcp-payments-conformance \
     --provider ./provider.json \
     --header "authorization: Bearer $PROCESSOR_API_KEY" \
     --wallet ./test-wallet.provider.json \
     --wallet-key-jwk ./test-wallet.private.jwk
   ```
   The suite drives your processor through `createLanePayments` and plays the test wallet at each `checkout_url`. A wallet vendor runs `runWalletConformance` from `@getonlane/mcp-payments/providers/conformance` against its wallet.
4. **Add your row:** Add your processor or wallet row to the appropriate table above (and, if requesting a built-in SDK export, add the canonical entry to `packages/mcp-payments/src/providers.json`) and open a pull request.
