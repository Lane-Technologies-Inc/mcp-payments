/**
 * @file Constants, limits and status values that every area of the SDK shares and the `mcp_payments` proto does not
 * define. It imports nothing from `src`. Proto enum codecs live in `lib/proto.ts`.
 */

/**
 * Key of a tool's AP2 block in `_meta` or `annotations`, and of the AP2 capability under `capabilities.experimental`.
 * Tool-contract hashing reads it.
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
export const LANE_USER_AGENT = 'lane-mcp-payments/0.4.0';
/**
 * The contract version this SDK speaks, as `YYYY-MM-DD`. The SDK sends it in `API_VERSION_HEADER` on every processor
 * call, and the processor answers in that version's message shapes.
 */
export const API_VERSION = '2026-12-08';
/** The request header that carries `API_VERSION`. */
export const API_VERSION_HEADER = 'mcp-payments-version';
/** The request header that carries the MCP server's canonical primary resource URL. */
export const RESOURCE_HEADER = 'x-lane-resource';
/** Hash domain of the `buyerId` derivation. */
export const BUYER_ID_DOMAIN = 'lane:buyer-id:v1';

/**
 * Refusal codes of the request itself. Every operation can answer `invalid_request` and `unauthorized`; an operation
 * on a named resource can answer `not_found`.
 */
export const REQUEST_ERROR_CODES = ['invalid_request', 'unauthorized', 'not_found'] as const;
/** One request refusal code: a request that fails the contract, a missing or unknown API key, or a missing resource. */
export type RequestErrorCode = (typeof REQUEST_ERROR_CODES)[number];

/** A claim the server stamps on signed mandates and receipts, taken from the API key. */
export type PaymentEnvironment = 'sandbox' | 'live';

/** The path, on the origin of its resource, where a merchant serves the key set of its `signingKeys` by default. */
export const MERCHANT_SIGNING_JWKS_PATH = '/.well-known/lane-sig-jwks.json';

/** The path, on the host of the resource, where a merchant serves `poppyManifest`. */
export const POPPY_PATH = '/.well-known/poppy.json';

/** Default JWS algorithm of generated keys, signed mandates and key-binding JWTs. */
export const DEFAULT_SIG_ALG = 'ES256';
/** JWS algorithms that an SD-JWT mandate's key-binding JWT and `SignerConfig.alg` may use. */
export const ALLOWED_SIG_ALGS = ['EdDSA', 'ES256', 'RS256'] as const;

/** The one currency that Lane prices in; Lane refuses every other value. */
export const CURRENCY = 'USD';
/** Most keys that receipt metadata may carry. */
export const MAX_RECEIPT_METADATA_KEYS = 50;
/** Deepest nesting that `normalizeJsonExtensions` accepts. */
export const MAX_EXTENSIONS_DEPTH = 12;
/** Largest size of the canonical JSON of an extensions map, in bytes, that `normalizeJsonExtensions` accepts. */
export const MAX_EXTENSIONS_BYTES = 64 * 1024;

/** Most characters the `billing_terms` of a `variable` cart line may hold. */
export const MAX_BILLING_TERMS_LENGTH = 280;
/** Most characters a billing `unit` on `VariablePrice.rate` or `ChargeUsage` may hold. */
export const MAX_BILLING_UNIT_LENGTH = 64;
/** Status of a recorded charge or subscription charge, as the processor and `emitCharge` answer it. */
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
  'mandate.revoked',
  'subscription.paused',
  'subscription.resumed',
  'subscription.cancelled',
  'settlement.succeeded',
  'settlement.failed',
] as const;
/** One webhook event name, from `WEBHOOK_EVENT_TYPES`. */
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
