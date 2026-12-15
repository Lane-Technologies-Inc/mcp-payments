/**
 * @file The constants, limits, literal types and status enums that every area of the SDK shares and that the proto
 * `mcp_payments` does not define. Files in every area import it, and it imports nothing from `src`. The explicit
 * proto-enum codecs live in `lib/proto.ts`.
 */

/**
 * Key of the AP2 block of a tool in `_meta` or `annotations`, and of the AP2 capability under
 * `capabilities.experimental`; tool-contract hashing reads it.
 */
export const LANE_AP2_EXTENSION = 'lane/ap2';
/** The AP2 version that the AP2 capability names. */
export const LANE_AP2_VERSION = '1.0';
/** Tool annotation or `_meta` key that lists the Lane tags of a tool; tool-contract hashing reads it. */
export const LANE_TAGS_ANNOTATION = 'lane/tags';
/** Tool annotation or `_meta` key that declares the Lane price of a tool; tool-contract hashing reads it. */
export const LANE_PRICE_ANNOTATION = 'lane/price';
/** Tool `_meta` or annotation key that lists the identity claims a tool needs; tool-contract hashing reads it. */
export const LANE_IDENTITY_CLAIMS_META = 'lane/identity-claims';
/** `user-agent` header value on every outbound Lane HTTP call. */
export const LANE_USER_AGENT = 'lane-mcp-payments/0.2.0';
/**
 * The API version of the contract that this SDK speaks, a date in the form `YYYY-MM-DD`. The SDK sends it in
 * `API_VERSION_HEADER` on every call to a processor, and the processor answers in the message shapes of that version.
 */
export const API_VERSION = '2026-12-08';
/** The request header that carries `API_VERSION`. */
export const API_VERSION_HEADER = 'mcp-payments-version';
/** Hash domain of the `buyerId` derivation in `identities/buyer-id.ts`. */
export const BUYER_ID_DOMAIN = 'lane:buyer-id:v1';

/**
 * Refusal codes of the request itself. Every operation can answer `invalid_request` and `unauthorized`; an operation
 * on a named resource can answer `not_found`.
 */
export const REQUEST_ERROR_CODES = ['invalid_request', 'unauthorized', 'not_found'] as const;
/** One request refusal code: a request that fails the contract, a missing or unknown API key, or a missing resource. */
export type RequestErrorCode = (typeof REQUEST_ERROR_CODES)[number];

/** Sandbox or live; a claim that the server stamps on signed mandates and receipts from the API key. */
export type PaymentEnvironment = 'sandbox' | 'live';

/** The path, on the origin of its resource, where a merchant serves the key set of its `signingKeys` by default. */
export const MERCHANT_SIGNING_JWKS_PATH = '/.well-known/lane-sig-jwks.json';

/** Default JWS algorithm of generated keys, signed mandates and key-binding JWTs. */
export const DEFAULT_SIG_ALG = 'ES256';
/**
 * The JWS algorithms that the key-binding JWT of an SD-JWT mandate and the merchant signing hook (`SignerConfig.alg`)
 * may use.
 */
export const ALLOWED_SIG_ALGS = ['EdDSA', 'ES256', 'RS256'] as const;

/** The one currency that Lane prices in; Lane refuses every other value. */
export const CURRENCY = 'USD';
/**
 * Most keys that receipt metadata may carry; `flatMetadata` and `normalizeReceiptMetadata` in
 * `mandates/data/normalize.ts` check it.
 */
export const MAX_RECEIPT_METADATA_KEYS = 50;
/**
 * Most events that one `telemetry.events` batch, and log records that one `telemetry.otlp_logs` delivery, may carry;
 * `verifyWebhook` refuses a larger batch.
 */
export const MAX_TELEMETRY_EVENTS_PER_BATCH = 500;
/** Deepest nesting that `normalizeJsonExtensions` accepts. */
export const MAX_EXTENSIONS_DEPTH = 12;
/** Largest size of the canonical JSON of an extensions map, in bytes, that `normalizeJsonExtensions` accepts. */
export const MAX_EXTENSIONS_BYTES = 64 * 1024;

/** Most characters the `billing_terms` of a `variable` cart line may hold. */
export const MAX_BILLING_TERMS_LENGTH = 280;
/** Most characters a billing `unit` on `VariablePrice.rate` or `ChargeUsage` may hold. */
export const MAX_BILLING_UNIT_LENGTH = 64;
/** Status of a recorded charge or subscription charge: the processor answer, `emitCharge` and `Subscription.emitCharge`. */
export const RecordStatus = {
  Recorded: 'recorded',
  ReauthorizationRequired: 'reauthorization_required',
  Refused: 'refused',
} as const;
/** One `RecordStatus` string value. */
export type RecordStatus = (typeof RecordStatus)[keyof typeof RecordStatus];

/** Status of a checkout handoff payload. */
export const HandoffStatus = {
  PaymentRequired: 'payment_required',
} as const;
/** One `HandoffStatus` string value. */
export type HandoffStatus = (typeof HandoffStatus)[keyof typeof HandoffStatus];

/** Funds status a payment receipt carries in `payment_status.status`. */
export const PaymentReceiptStatusValue = {
  FundsHeld: 'funds_held',
  FundsEscrowed: 'funds_escrowed',
  FundsSettled: 'funds_settled',
  Pending: 'pending',
  Failed: 'failed',
} as const;
/** One `PaymentReceiptStatusValue` string value. */
export type PaymentReceiptStatusValue = (typeof PaymentReceiptStatusValue)[keyof typeof PaymentReceiptStatusValue];

/** The event types that Lane sends in the envelope of a webhook to the merchant's events endpoint. */
export const WEBHOOK_EVENT_TYPES = [
  'dispute.evidence_requested',
  'hold.reauthorization_requested',
  'mandate.approved',
  'mandate.declined',
  'mandate.expired',
  'mandate.cancelled',
  'mandate.reauthorized',
  'subscription.paused',
  'subscription.resumed',
  'subscription.cancelled',
  'telemetry.events',
  'settlement.succeeded',
  'settlement.failed',
] as const;
/** One webhook event name, from `WEBHOOK_EVENT_TYPES`. */
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
