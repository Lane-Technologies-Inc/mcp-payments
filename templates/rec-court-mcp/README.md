# Rec Court Booking MCP Template (`mcp-use` + `@getonlane/mcp-payments` + `api.rec.us` + Browser Use v4)

Copy-and-deploy starter template for a public recreation court booking MCP server built with [`mcp-use`](https://www.npmjs.com/package/mcp-use) 2.x, [`@getonlane/mcp-payments`](https://www.npmjs.com/package/@getonlane/mcp-payments), the live Rec.us JSON API (`https://api.rec.us`), and optional [Browser Use Cloud v4](https://docs.browser-use.com) checkout execution.

## How it works

1. **Live discovery, availability, and pricing (`src/rec-api.ts`):** Queries `https://api.rec.us` directly over HTTPS (no browser required for reads):
   - `GET /v1/locations/availability?organizationSlug=...&publishedSites=true` lists live parks (defaults to `san-francisco-rec-park`).
   - `GET /v1/locations/{locationId}?publishedSites=true` reads structured court rules (`fixed-slots` policies, `allowedReservationDurations`, `courtSportId`, walk-up courts, and `availableSlots`), falling back to `GET /v1/locations/{locationId}/schedule` when needed.
   - `GET /v1/price?siteId=...&from=...&to=...` quotes the authoritative live price in integer cents (never fabricated).
2. **Buyer payment acceptance (`@getonlane/mcp-payments`):**
   - `buy_day_pass` uses `lane.paidTool` (`$10.00` fixed price) with `requiredBuyerFields: ['email']`.
   - `add_court_slot`, `add_booking_addon`, `remove_booking_item`, `view_booking_session`, and `checkout_booking` use `lane.tool` bound to `session_id`. Each staged court slot commits its exact Rec.us `location_id`, `court_id`, `court_sport_id`, `date`, `start_time`, `end_time`, and `duration_minutes` inside the signed AP2 `CartMandate` line item `extensions`.
   - `checkout_booking` uses `ctx.startBillingSession({autoClose: true, requiredBuyerFields: ['email']})`. If live Rec.us re-validation, hold creation, or pre-click checkout fails, the handler returns an error and `autoClose: true` cancels the Lane checkout without charging the buyer.
3. **Upstream Rec.us session, card on file, and fulfillment (`src/courts.ts` + `src/browser-use.ts`):**
   - **Read-only + sandbox mode (no Rec.us session):** Reads and live prices come from `api.rec.us`, and paid bookings confirm in the local sandbox ledger (`fulfillment_mode: "sandbox_local"`).
   - **Rec.us session acquisition:** Acquires a live Firebase ID token (`firebaseLocalStorageDb`) via one of three paths:
     1. Browser-free HTTP auth (`REC_REFRESH_TOKEN` + `REC_FIREBASE_API_KEY`, or `REC_EMAIL` + `REC_PASSWORD` + `REC_FIREBASE_API_KEY`, or pre-minted `REC_ID_TOKEN`). With `REC_REFRESH_TOKEN` + `REC_FIREBASE_API_KEY` and a card already on file, no browser is needed at runtime — tokens auto-refresh over HTTPS and bookings pay via `POST /v1/orders/{orderId}/pay`.
     2. Local Chromium CDP (`REC_CDP_URL=http://127.0.0.1:9222`): sign in at `https://www.rec.us/locations` (`Log in` -> `input[name="email"]` -> `Continue with email`), and `extractRecSessionFromCdp` reads the live Firebase session directly over WebSocket CDP.
     3. Browser Use Cloud v4 (`BROWSER_USE_API_KEY` + `BROWSER_USE_PROFILE_ID`): `BrowserUseClient.acquireRecSession` opens a hosted US Chromium browser (`solveCaptchas: false`), reads `firebaseLocalStorageDb` over its `cdpUrl`, and stops the browser. Call `openInteractiveSetupSession()` to get a human `liveUrl` for one-time sign-in or card entry.
   - **Adding a card on file (never touches Lane):** Open `https://www.rec.us/app/profile/payment-methods` in the signed-in Chromium window (or Browser Use `liveUrl`) and enter the card directly in Rec.us's Stripe Elements form (`POST /v1/users/{userId}/payment-methods` -> `stripe.confirmSetup` -> `POST .../confirm`). Inspect readiness anytime with `rec_account_status` (`GET /v1/users/me`, `GET /v1/users/{id}/has-card-on-file`, masked `GET /v1/users/{id}/payment-methods`).
   - **Holding and paying:** Holds the real court via `POST /v1/reservations` (never retried; reconciles via `GET /v1/orders/current`). When `REC_COMMIT_BOOKING=false` (default), rehearses and releases the hold via `DELETE /v1/order-items/{id}` unless `REC_HOLD_ONLY=true`. When `REC_COMMIT_BOOKING=true`:
     - If a saved card `paymentMethodId` is on file (or pinned via `REC_PAYMENT_METHOD_ID`), calls `POST /v1/orders/{orderId}/pay` directly via API (`fulfillment_mode: "rec_api_saved_card"`).
     - If 3DS (`requires_action`) is returned or no saved API payment method is listed, falls back to Browser Use v4 on `https://www.rec.us/cart/checkout` (`fulfillment_mode: "browser_use_commit"`, `solveCaptchas: false`, run-scoped `secretBindings` locked to `rec.us`).
     - Verifies the booking via `GET /v1/users/{id}/bookings` and cancels upstream via `POST /v1/bookings/bulk-cancel` on `cancel_reservation`.

## What this template includes

| File | Purpose |
| --- | --- |
| [`src/app.ts`](./src/app.ts) | `createRecCourtServer()` wiring 12 `mcp-use` tools, 4 MCP Apps UI resources, `lane.paidTool`, `lane.tool`, `lane.webhooks.on`, `/health`, and optional `/webhooks/lane` |
| [`src/ui.ts`](./src/ui.ts) | Self-contained SEP-1865 MCP Apps HTML resources (`text/html;profile=mcp-app`) for park explorer, availability grid, booking cart / Lane Checkout handoff / receipts, and Rec.us account readiness |
| [`src/rec-api.ts`](./src/rec-api.ts) | Native HTTPS client for `api.rec.us`, Firebase auth/refresh, structured availability, live `/v1/price` quotes, saved payment method checks, and `/v1/orders/{id}/pay` |
| [`src/browser-use.ts`](./src/browser-use.ts) | Zero-dependency Chrome DevTools Protocol (CDP) Firebase session extractor and Browser Use Cloud v4 client (`/browsers` and `/runs` with `secretBindings` and `solveCaptchas: false`) |
| [`src/courts.ts`](./src/courts.ts) | Fulfillment state machine, live slot validation, hold/pay/release/cancel lifecycle, account readiness check, add-on catalog, and local reservation/evidence ledger |
| [`src/caller.ts`](./src/caller.ts) | Fail-closed bearer token authentication scaffold (`authenticateRequest` / `callerFromVerifiedToken`) |
| [`src/config.ts`](./src/config.ts) | Startup validation for Lane, Rec.us, Chromium CDP, and Browser Use environment variables |
| [`src/server.ts`](./src/server.ts) | Runnable Node HTTP entrypoint |
| [`src/server.test.ts`](./src/server.test.ts) | Zero-network Vitest suite mocking `api.rec.us`, Chromium CDP, Browser Use v4, and Lane Connect |

## Tools

| Tool | Auth | Behavior |
| --- | --- | --- |
| `search_courts` | Public | Queries live parks from `api.rec.us` (`query`, `city`, `sport`, `limit`, `offset`) plus add-ons and day pass pricing |
| `check_availability` | Public | Queries live bookable slots, walk-up courts, published dates, and real `/v1/price` quotes for a `location_id` and `YYYY-MM-DD` date |
| `buy_day_pass` | Required | `lane.paidTool` (`$10.00`); verifies `location_id` against `api.rec.us` and issues a `PASS-...` drop-in pass with receipt |
| `add_court_slot` | Required | `lane.tool` (`billingSession`); validates slot availability, quotes live price from `api.rec.us`, and stages the court line item with signed `extensions` |
| `add_booking_addon` | Required | `lane.tool` (`billingSession`); stages optional lighting, paddle/racket kits, ball machine rentals, or guest passes |
| `remove_booking_item` | Required | `lane.tool` (`billingSession`); removes a court slot or add-on from an open session |
| `view_booking_session` | Required | `lane.tool` (`billingSession`); inspects staged items, `due_now_cents`, `predicted_budget_cents`, and checkout status |
| `checkout_booking` | Required | `lane.tool` (`billingSession`); collects buyer payment via Lane, re-verifies live availability/price, fulfills against `api.rec.us` (`rec_api_saved_card` or Browser Use v4), and stores dispute evidence |
| `list_reservations` | Required | Lists the caller's reservations plus live upcoming Rec.us bookings when Rec.us auth is configured |
| `cancel_reservation` | Required | Cancels upstream Rec.us booking (`bulk-cancel`) or active hold, reverses the Lane checkout via `ctx.reverse`, and marks cancelled |
| `verify_rec_sms` | Required | Checks Rec.us mobile SMS verification freshness (`status`), requests a code (`send`), or submits one (`verify`) before holding |
| `rec_account_status` | Required | Inspects live Rec.us session source, Rec.us user UUID, saved card on file (masked brand/last4), SMS freshness, and direct URLs to sign in or add a card |

## Environment variables

Keep secrets in `.env` (gitignored by `.gitignore`) or your deployment platform's secret manager. Never commit `.env` files, `LANE_API_KEY`, `LANE_CLIENT_SECRET`, `REC_REFRESH_TOKEN`, `REC_ID_TOKEN`, `REC_PASSWORD`, or `BROWSER_USE_API_KEY`.

| Variable | Required | Description |
| --- | --- | --- |
| `LANE_API_KEY` | Yes* | Lane merchant API key (`lane_org_sk_test_...` or `lane_org_sk_live_...`); required unless `LANE_CLIENT_ID` + `LANE_CLIENT_SECRET` are set |
| `RESOURCE` | Deploy | Public HTTPS MCP endpoint URL (defaults to `http://localhost:${PORT}/mcp`) |
| `PORT` | No | Listening port (default `3000`) |
| `LANE_CLIENT_ID`, `LANE_CLIENT_SECRET` | Yes* | Alternative HTTP Basic server credentials (or `LANE_CLIENT_ID` alone as `x-lane-client-id` with `LANE_API_KEY`) |
| `LANE_WEBHOOK_SECRET` | No | Standard Webhooks secret (`whsec_...`) enabling `POST /webhooks/lane` |
| `REC_ORG_SLUG` | No | Rec.us parks organization slug (default `san-francisco-rec-park`) |
| `REC_REGION_ID` | No | Optional Rec.us region UUID when querying without an org slug |
| `REC_API_BASE` | No | Override Rec.us API origin (default `https://api.rec.us`) |
| `REC_EMAIL`, `REC_PASSWORD`, `REC_FIREBASE_API_KEY` | No | Operator Rec.us credentials for authenticated holds, SMS verification, bookings, and cancellations |
| `REC_ID_TOKEN`, `REC_REFRESH_TOKEN`, `REC_LOCAL_ID` | No | Alternative pre-minted Firebase session for `api.rec.us` |
| `REC_CDP_URL` | No | Local Chromium DevTools endpoint (for example `http://127.0.0.1:9222`) or remote `wss://` CDP URL to extract the signed-in Rec.us Firebase session |
| `REC_PAYMENT_METHOD_ID` | No | Optional Rec.us saved payment method UUID to charge via `POST /v1/orders/{orderId}/pay` when `REC_COMMIT_BOOKING=true` |
| `REC_HOLD_ONLY` | No | Set `true` to keep 10-minute `api.rec.us` holds open without charging |
| `REC_COMMIT_BOOKING` | No | Set `true` to commit upstream Rec.us bookings using the saved card on file (`rec_api_saved_card`) or Browser Use `/cart/checkout` (default `false` = rehearsal) |
| `BROWSER_USE_API_KEY` | No | Browser Use Cloud v4 API key (`bu_...`) for hosted session acquisition and `/cart/checkout` execution |
| `BROWSER_USE_PROFILE_ID` | No | Optional persistent Browser Use profile UUID signed into `www.rec.us` |
| `BROWSER_USE_MODEL` | No | Optional Browser Use v4 model override |
| `BROWSER_USE_MAX_COST_USD` | No | Per-run Browser Use cost cap in USD (default `1`) |

## Run locally

```bash
pnpm install
LANE_API_KEY=lane_org_sk_test_... pnpm dev
```

Run tests and typecheck (zero network calls):

```bash
pnpm test
pnpm typecheck
```
