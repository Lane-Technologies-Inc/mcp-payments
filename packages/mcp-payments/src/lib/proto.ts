/**
 * @file Protobuf wire helpers stored in `lib/`: scalar rules (`WireError`, `centsToProto`, `centsFromProto`,
 * `instantToProto`, `instantFromProto`, `jsonObject`, `present`) and explicit proto-enum codecs for domain
 * `fromProto`/`toProto` methods and external JSON/JWS/MIME/webhook formats.
 */

import {create, fromBinary, toBinary, type JsonObject} from '@bufbuild/protobuf';
import {timestampFromMs, timestampMs, type Timestamp} from '@bufbuild/protobuf/wkt';
import {
  BuyerField as ProtoBuyerField,
  MandateKind as ProtoMandateKind,
  RecurrenceFrequency as ProtoRecurrenceFrequency,
  RefusalCode as ProtoRefusalCode,
} from '@getonlane/mcp-payments-proto/common/v1';
import {
  AttributionStatus as ProtoAttributionStatus,
  BuyerCheckoutStatus as ProtoBuyerCheckoutStatus,
  BuyerIdentitiesSort as ProtoBuyerIdentitiesSort,
  CatalogSyncMode as ProtoCatalogSyncMode,
  CheckoutSessionStatus as ProtoCheckoutSessionStatus,
  CheckoutState as ProtoCheckoutState,
  CloseStatus as ProtoCloseStatus,
  CreateSessionRequestSchema,
  DisputeEvidenceStatus as ProtoDisputeEvidenceStatus,
  DisputeFileContentType as ProtoDisputeFileContentType,
  PaymentMethodRail as ProtoPaymentMethodRail,
  ReversalStatus as ProtoReversalStatus,
  SavePaymentMethodMode as ProtoSavePaymentMethodMode,
  SubscriptionStatus as ProtoSubscriptionStatus,
  VaultedCardChargeMode as ProtoVaultedCardChargeMode,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  CancellationSource as ProtoCancellationSource,
  DisputeSource as ProtoDisputeSource,
  TelemetryEventType as ProtoTelemetryEventType,
} from '@getonlane/mcp-payments-proto/webhook/v1';
import {REQUEST_ERROR_CODES, type RequestErrorCode} from '../definitions.js';
import type {Instant} from './instant.js';
import {stableJson} from './json.js';

/**
 * A value that the protobuf wire cannot carry, or a request field that breaks the contract. Its `code` is
 * `invalid_request`, so the engine answers it as that refusal.
 */
export class WireError extends RangeError {
  override readonly name = 'WireError';
  readonly code = 'invalid_request';
}

const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_CENTS = BigInt(Number.MIN_SAFE_INTEGER);

/** Converts integer cents to the `int64` of the wire. Throws `WireError` for a number that is not a safe integer. */
export function centsToProto(cents: number, field: string): bigint {
  if (!Number.isSafeInteger(cents)) throw new WireError(`${field} must be a safe integer number of cents; got ${String(cents)}`);
  return BigInt(cents);
}

/** Converts the `int64` cents of the wire to a number. Throws `WireError` for a value outside the safe integers. */
export function centsFromProto(cents: bigint, field: string): number {
  if (cents > MAX_CENTS || cents < MIN_CENTS) throw new WireError(`${field} must be a safe integer number of cents; got ${cents}`);
  return Number(cents);
}

const exactInstant = (ms: number): Instant | null => {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999 ? null : date.toISOString();
};

/** Converts an `Instant` to a `Timestamp`. Throws `WireError` for text that is not an `Instant`. */
export function instantToProto(instant: Instant, field: string): Timestamp {
  const ms = Date.parse(instant);
  if (exactInstant(ms) !== instant) throw new WireError(`${field} must be an Instant (ISO 8601 UTC with three decimals and Z); got ${instant}`);
  return timestampFromMs(ms);
}

/**
 * Converts a `Timestamp` to an `Instant`. Throws `WireError` for an absent `Timestamp`, a fraction of a millisecond,
 * and a time outside the years 0000 to 9999.
 */
export function instantFromProto(timestamp: Timestamp | undefined, field: string): Instant {
  if (!timestamp) throw new WireError(`${field} is required`);
  if (timestamp.nanos < 0 || timestamp.nanos > 999_999_999 || timestamp.nanos % 1_000_000 !== 0) {
    throw new WireError(`${field} must be a whole number of milliseconds`);
  }
  const instant = exactInstant(timestampMs(timestamp));
  if (instant === null) throw new WireError(`${field} is outside the years 0000 to 9999`);
  return instant;
}

/**
 * Converts a JSON object to the `JsonObject` of a `Struct`: drops `undefined` members and refuses non-JSON numbers or
 * lone surrogates with `WireError`.
 */
export function jsonObject(value: Readonly<Record<string, unknown>>, field: string): JsonObject {
  try {
    return JSON.parse(stableJson(value)) as JsonObject;
  } catch (err) {
    throw new WireError(`${field}: ${err instanceof Error ? err.message : 'not JSON'}`);
  }
}

/** Answers `value`. Throws `WireError` when a required message field is absent. */
export function present<T>(value: T | undefined, field: string): T {
  if (value === undefined) throw new WireError(`${field} is required`);
  return value;
}

/** Bidirectional converter between a generated proto enum and its external string spelling. */
export type ProtoEnumCodec<P extends number, S extends string> = {
  readonly values: readonly S[];
  readonly fromProto: (value: number, field: string) => S;
  readonly toProto: (value: S, field?: string) => P;
};

function protoEnum<P extends number, const S extends string>(
  name: string,
  entries: readonly (readonly [P, S])[],
): ProtoEnumCodec<P, S> {
  const fromMap = new Map<number, S>(entries);
  const toMap = new Map<string, P>(entries.map(([p, s]) => [s, p]));
  return Object.freeze({
    values: Object.freeze(entries.map(([, s]) => s)),
    fromProto(value: number, field: string): S {
      const out = fromMap.get(value);
      if (out === undefined) throw new WireError(`${field} has no value, or a value that Lane does not know: ${value}`);
      return out;
    },
    toProto(value: S, field = name): P {
      const out = toMap.get(value);
      if (out === undefined) throw new WireError(`${field} has a value that Lane does not know: ${String(value)}`);
      return out;
    },
  });
}

/** Codec for proto `RefusalCode` and external MCP/HTTP refusal code strings. */
export const refusalCodeCodec = protoEnum('RefusalCode', [
  [ProtoRefusalCode.AP2_CALLER_UNAUTHENTICATED, 'ap2_caller_unauthenticated'],
  [ProtoRefusalCode.AP2_OWNER_MISMATCH, 'ap2_owner_mismatch'],
  [ProtoRefusalCode.AP2_MANDATE_MISSING, 'ap2_mandate_missing'],
  [ProtoRefusalCode.AP2_PAYMENT_RECEIPT_MISSING, 'ap2_payment_receipt_missing'],
  [ProtoRefusalCode.AP2_PAYMENT_RECEIPT_INVALID, 'ap2_payment_receipt_invalid'],
  [ProtoRefusalCode.AP2_PROCESSOR_NOT_ACCEPTED, 'ap2_processor_not_accepted'],
  [ProtoRefusalCode.AP2_PRODUCT_UNAVAILABLE, 'ap2_product_unavailable'],
  [ProtoRefusalCode.AP2_CART_EMPTY, 'ap2_cart_empty'],
  [ProtoRefusalCode.AP2_CART_FROZEN, 'ap2_cart_frozen'],
  [ProtoRefusalCode.AP2_CART_LINES_CONFLICT, 'ap2_cart_lines_conflict'],
  [ProtoRefusalCode.AP2_EVENT_ADMISSION_FAILED, 'ap2_event_admission_failed'],
  [ProtoRefusalCode.AP2_CART_HASH_MISMATCH, 'ap2_cart_hash_mismatch'],
  [ProtoRefusalCode.AP2_TOOL_REVISION_CHANGED, 'ap2_tool_revision_changed'],
  [ProtoRefusalCode.AP2_ARGS_HASH_MISMATCH, 'ap2_args_hash_mismatch'],
  [ProtoRefusalCode.AP2_MANDATE_REPLAYED, 'ap2_mandate_replayed'],
  [ProtoRefusalCode.AP2_MANDATE_EXPIRED, 'ap2_mandate_expired'],
  [ProtoRefusalCode.AP2_ENVIRONMENT_MISMATCH, 'ap2_environment_mismatch'],
  [ProtoRefusalCode.AP2_BUYER_FIELDS_MISSING, 'ap2_buyer_fields_missing'],
  [ProtoRefusalCode.AP2_BUYER_IDENTITY_MISMATCH, 'ap2_buyer_identity_mismatch'],
  [ProtoRefusalCode.AP2_CHECKOUT_CLOSED, 'ap2_checkout_closed'],
  [ProtoRefusalCode.AP2_CHARGE_INVALID, 'ap2_charge_invalid'],
  [ProtoRefusalCode.STORE_CONFLICT, 'store_conflict'],
  [ProtoRefusalCode.INVALID_REQUEST, 'invalid_request'],
  [ProtoRefusalCode.NOT_FOUND, 'not_found'],
] as const);

/** Codec for proto `BuyerField` and AP2 JWS buyer field strings. */
export const buyerFieldCodec = protoEnum('BuyerField', [
  [ProtoBuyerField.EMAIL, 'email'],
  [ProtoBuyerField.PHONE, 'phone'],
  [ProtoBuyerField.NAME, 'name'],
  [ProtoBuyerField.SHIPPING_ADDRESS, 'shipping_address'],
  [ProtoBuyerField.BILLING_ADDRESS, 'billing_address'],
  [ProtoBuyerField.DATE_OF_BIRTH, 'date_of_birth'],
] as const);

/** Codec for proto `MandateKind` and merchant-signed artifact kind strings. */
export const mandateKindCodec = protoEnum('MandateKind', [
  [ProtoMandateKind.CART, 'cart'],
  [ProtoMandateKind.CHARGE_RECEIPT, 'charge_receipt'],
  [ProtoMandateKind.ORDER_CONFIRMATION, 'order_confirmation'],
  [ProtoMandateKind.DELIVERY_ATTESTATION, 'delivery_attestation'],
] as const);

/** Codec for proto `RecurrenceFrequency` and AP2 `payment.agent_recurrence` frequency strings. */
export const recurrenceFrequencyCodec = protoEnum('RecurrenceFrequency', [
  [ProtoRecurrenceFrequency.DAILY, 'DAILY'],
  [ProtoRecurrenceFrequency.WEEKLY, 'WEEKLY'],
  [ProtoRecurrenceFrequency.BIWEEKLY, 'BIWEEKLY'],
  [ProtoRecurrenceFrequency.MONTHLY, 'MONTHLY'],
  [ProtoRecurrenceFrequency.QUARTERLY, 'QUARTERLY'],
  [ProtoRecurrenceFrequency.ANNUALLY, 'ANNUALLY'],
] as const);

/** Codec for proto `CatalogSyncMode`. */
export const catalogSyncModeCodec = protoEnum('CatalogSyncMode', [
  [ProtoCatalogSyncMode.UPSERT, 'upsert'],
  [ProtoCatalogSyncMode.REPLACE, 'replace'],
] as const);

/** Codec for proto `CheckoutState`. */
export const checkoutStateCodec = protoEnum('CheckoutState', [
  [ProtoCheckoutState.AWAITING_APPROVAL, 'awaiting_approval'],
  [ProtoCheckoutState.AUTHORIZED, 'authorized'],
  [ProtoCheckoutState.CLOSED, 'closed'],
  [ProtoCheckoutState.CANCELLED, 'cancelled'],
] as const);

/** Codec for proto `CheckoutSessionStatus`. */
export const checkoutSessionStatusCodec = protoEnum('CheckoutSessionStatus', [
  [ProtoCheckoutSessionStatus.AWAITING_APPROVAL, 'awaiting_approval'],
  [ProtoCheckoutSessionStatus.AUTHORIZED, 'authorized'],
  [ProtoCheckoutSessionStatus.CLOSED, 'closed'],
  [ProtoCheckoutSessionStatus.CANCELLED, 'cancelled'],
  [ProtoCheckoutSessionStatus.DECLINED, 'declined'],
  [ProtoCheckoutSessionStatus.EXPIRED, 'expired'],
] as const);

/** Codec for proto `SubscriptionStatus`. */
export const subscriptionStatusCodec = protoEnum('SubscriptionStatus', [
  [ProtoSubscriptionStatus.ACTIVE, 'active'],
  [ProtoSubscriptionStatus.PAUSED, 'paused'],
  [ProtoSubscriptionStatus.CANCELLED, 'cancelled'],
] as const);

/** Codec for proto `PaymentMethodRail`. */
export const paymentMethodRailCodec = protoEnum('PaymentMethodRail', [
  [ProtoPaymentMethodRail.WALLET, 'wallet'],
  [ProtoPaymentMethodRail.HOSTED_CARD, 'hosted_card'],
] as const);

/** Codec for proto `SavePaymentMethodMode`. */
export const savePaymentMethodCodec = protoEnum('SavePaymentMethodMode', [
  [ProtoSavePaymentMethodMode.OPTIONAL, 'optional'],
  [ProtoSavePaymentMethodMode.REQUIRED, 'required'],
  [ProtoSavePaymentMethodMode.NEVER, 'never'],
] as const);

/** Codec for proto `VaultedCardChargeMode`. */
export const vaultedCardChargeModeCodec = protoEnum('VaultedCardChargeMode', [
  [ProtoVaultedCardChargeMode.CONFIRM, 'confirm'],
  [ProtoVaultedCardChargeMode.AUTO_CHARGE, 'auto_charge'],
] as const);

/** Codec for proto `CloseStatus`. */
export const closeStatusCodec = protoEnum('CloseStatus', [
  [ProtoCloseStatus.CLOSED, 'closed'],
  [ProtoCloseStatus.DELIVERED, 'delivered'],
] as const);

/** Codec for proto `ReversalStatus`. */
export const reversalStatusCodec = protoEnum('ReversalStatus', [
  [ProtoReversalStatus.REFUNDED, 'refunded'],
  [ProtoReversalStatus.VOIDED, 'voided'],
  [ProtoReversalStatus.REVERSED, 'reversed'],
  [ProtoReversalStatus.PENDING_REVERSAL, 'pending_reversal'],
] as const);

/** Codec for proto `BuyerIdentitiesSort`. */
export const buyerIdentitiesSortCodec = protoEnum('BuyerIdentitiesSort', [
  [ProtoBuyerIdentitiesSort.TOP_SPEND, 'top_spend'],
  [ProtoBuyerIdentitiesSort.CHECKOUT_COUNT, 'checkout_count'],
  [ProtoBuyerIdentitiesSort.LAST_SEEN, 'last_seen'],
] as const);

/** Codec for proto `BuyerCheckoutStatus`. */
export const buyerCheckoutStatusCodec = protoEnum('BuyerCheckoutStatus', [
  [ProtoBuyerCheckoutStatus.AUTHORIZED, 'authorized'],
  [ProtoBuyerCheckoutStatus.CLOSED, 'closed'],
  [ProtoBuyerCheckoutStatus.WORK_DELIVERED, 'work_delivered'],
  [ProtoBuyerCheckoutStatus.CANCELLED, 'cancelled'],
] as const);

/** Codec for proto `DisputeEvidenceStatus`. */
export const disputeEvidenceStatusCodec = protoEnum('DisputeEvidenceStatus', [
  [ProtoDisputeEvidenceStatus.SUBMITTED, 'submitted'],
  [ProtoDisputeEvidenceStatus.ACCEPTED, 'accepted'],
] as const);

/** Codec for proto `AttributionStatus`. */
export const attributionStatusCodec = protoEnum('AttributionStatus', [
  [ProtoAttributionStatus.VERIFIED, 'verified'],
  [ProtoAttributionStatus.UNVERIFIED, 'unverified'],
  [ProtoAttributionStatus.MISMATCH, 'mismatch'],
] as const);

/** Codec for proto `DisputeFileContentType` and HTTP MIME content types. */
export const disputeFileContentTypeCodec = protoEnum('DisputeFileContentType', [
  [ProtoDisputeFileContentType.APPLICATION_PDF, 'application/pdf'],
  [ProtoDisputeFileContentType.IMAGE_PNG, 'image/png'],
  [ProtoDisputeFileContentType.IMAGE_JPEG, 'image/jpeg'],
  [ProtoDisputeFileContentType.APPLICATION_JSON, 'application/json'],
  [ProtoDisputeFileContentType.TEXT_PLAIN, 'text/plain'],
] as const);

/** Codec for proto `DisputeSource`. */
export const disputeSourceCodec = protoEnum('DisputeSource', [
  [ProtoDisputeSource.ESCROW_REVERSAL, 'escrow_reversal'],
  [ProtoDisputeSource.WALLET_DISPUTE, 'wallet_dispute'],
  [ProtoDisputeSource.CARD_NETWORK, 'card_network'],
] as const);

/** Codec for proto `CancellationSource`. */
export const cancellationSourceCodec = protoEnum('CancellationSource', [
  [ProtoCancellationSource.BUYER, 'buyer'],
  [ProtoCancellationSource.MERCHANT, 'merchant'],
  [ProtoCancellationSource.PROCESSOR, 'processor'],
] as const);

/** Codec for proto `TelemetryEventType` and webhook telemetry event names. */
export const telemetryEventTypeCodec = protoEnum('TelemetryEventType', [
  [ProtoTelemetryEventType.PAYMENT_HANDOFF, 'payment.handoff'],
  [ProtoTelemetryEventType.PAYMENT_REFUSED, 'payment.refused'],
  [ProtoTelemetryEventType.PAYMENT_AUTHORIZED, 'payment.authorized'],
  [ProtoTelemetryEventType.PAYMENT_CHARGED, 'payment.charged'],
  [ProtoTelemetryEventType.PAYMENT_REAUTHORIZATION_REQUIRED, 'payment.reauthorization_required'],
  [ProtoTelemetryEventType.PAYMENT_CANCELLED, 'payment.cancelled'],
  [ProtoTelemetryEventType.PAYMENT_CONFIRMED, 'payment.confirmed'],
  [ProtoTelemetryEventType.PAYMENT_DELIVERED, 'payment.delivered'],
] as const);

/** Extracts the external string union type from a `ProtoEnumCodec`. */
type CodecValue<C> = C extends ProtoEnumCodec<number, infer S> ? S : never;

/** One refusal code that a `Refusal` carries: every proto `RefusalCode` but `UNSPECIFIED`. */
export type RefusalCodeValue = CodecValue<typeof refusalCodeCodec>;
/** One AP2 refusal code: the `errorCode` of every refused answer of a client operation. */
export type Ap2ErrorCode = Exclude<RefusalCodeValue, RequestErrorCode>;
/** Standardized AP2 Gate refusal codes, returned as `error` in the JSON text of a refused tool result. */
export const AP2_ERROR_CODES: readonly Ap2ErrorCode[] = Object.freeze(
  refusalCodeCodec.values.filter((c): c is Ap2ErrorCode => !(REQUEST_ERROR_CODES as readonly string[]).includes(c)),
);
/** One buyer field that a CartMandate may request and an OpenPaymentMandate may disclose. */
export type BuyerField = CodecValue<typeof buyerFieldCodec>;
/** One merchant-signed artifact kind that Connect `SigningRequired` prepares for client-side signing. */
export type SignableMandateKind = CodecValue<typeof mandateKindCodec>;
/** One frequency of a recurring cart line: an AP2 `payment.agent_recurrence` frequency but `ON_DEMAND`. */
export type PeriodFrequency = CodecValue<typeof recurrenceFrequencyCodec>;
/** One AP2 `payment.agent_recurrence` frequency: `ON_DEMAND` or the frequency of a recurring cart line. */
export type RecurrenceFrequency = 'ON_DEMAND' | PeriodFrequency;
/** How a catalog sync treats the products that it leaves out: `upsert` keeps them, and `replace` archives them. */
export type CatalogSyncMode = CodecValue<typeof catalogSyncModeCodec>;
/** One rail that a checkout handoff can offer: `wallet` or `hosted_card`. */
export type PaymentMethodRail = CodecValue<typeof paymentMethodRailCodec>;
/** What the hosted card form offers to do with the card. */
export type SavePaymentMethodMode = CodecValue<typeof savePaymentMethodCodec>;
/** How `requirePayment` uses a saved card: `confirm` or `auto_charge`. */
export type VaultedCardChargeMode = CodecValue<typeof vaultedCardChargeModeCodec>;
/** How a close ended: `closed` without a proof hash, and `delivered` with one. */
export type CloseStatus = CodecValue<typeof closeStatusCodec>;
/** Outcome status of a checkout reversal or refund. */
export const ReversalStatus = Object.freeze({
  Refunded: 'refunded',
  Voided: 'voided',
  Reversed: 'reversed',
  PendingReversal: 'pending_reversal',
} as const);
/** One `ReversalStatus` value. */
export type ReversalStatus = CodecValue<typeof reversalStatusCodec>;
/** One sort order of `LaneIdentities.list`. */
export type BuyerIdentitiesSort = CodecValue<typeof buyerIdentitiesSortCodec>;
/** One content type of a supporting file of a dispute contest. */
export type DisputeFileContentType = CodecValue<typeof disputeFileContentTypeCodec>;
/** One source of a dispute. */
export type DisputeSource = CodecValue<typeof disputeSourceCodec>;
/** Who cancelled a mandate or a subscription. */
export type CancellationSource = CodecValue<typeof cancellationSourceCodec>;
/** One type of a payment telemetry event that Lane sends in `telemetry.events`. */
export type TelemetryEventType = CodecValue<typeof telemetryEventTypeCodec>;

/** Status of a `BuyerHistoryEntry`: the step of the checkout that the SDK recorded last. */
export const BuyerCheckoutStatus = Object.freeze({
  Authorized: 'authorized',
  Closed: 'closed',
  WorkDelivered: 'work_delivered',
  Cancelled: 'cancelled',
} as const);
/** One `BuyerCheckoutStatus` value. */
export type BuyerCheckoutStatus = CodecValue<typeof buyerCheckoutStatusCodec>;

/** State of the merchant's local `Checkout`. */
export const CheckoutState = Object.freeze({
  AwaitingApproval: 'awaiting_approval',
  Authorized: 'authorized',
  Closed: 'closed',
  Cancelled: 'cancelled',
} as const);
/** One `CheckoutState` value. */
export type CheckoutState = CodecValue<typeof checkoutStateCodec>;

/** Status of the processor's `CheckoutSession`. */
export const CheckoutSessionStatus = Object.freeze({
  AwaitingApproval: 'awaiting_approval',
  Authorized: 'authorized',
  Closed: 'closed',
  Cancelled: 'cancelled',
  Declined: 'declined',
  Expired: 'expired',
} as const);
/** One `CheckoutSessionStatus` value. */
export type CheckoutSessionStatus = CodecValue<typeof checkoutSessionStatusCodec>;

/** Status of a `SessionSubscription`. */
export const SubscriptionStatus = Object.freeze({
  Active: 'active',
  Paused: 'paused',
  Cancelled: 'cancelled',
} as const);
/** One `SubscriptionStatus` value. */
export type SubscriptionStatus = CodecValue<typeof subscriptionStatusCodec>;

/** Status of a dispute evidence submission. */
export const DisputeEvidenceStatus = Object.freeze({
  Submitted: 'submitted',
  Accepted: 'accepted',
} as const);
/** One `DisputeEvidenceStatus` value. */
export type DisputeEvidenceStatus = CodecValue<typeof disputeEvidenceStatusCodec>;

/** Whether the hash of the evidence of a dispute contest matches the proof hash that the checkout committed. */
export const AttributionStatus = Object.freeze({
  Verified: 'verified',
  Unverified: 'unverified',
  Mismatch: 'mismatch',
} as const);
/** One `AttributionStatus` value. */
export type AttributionStatus = CodecValue<typeof attributionStatusCodec>;

/** One unsigned artifact prepared by the server for client-side signing. */
export type UnsignedMandate = {
  readonly kind: SignableMandateKind;
  readonly jwtType: string;
  readonly claims: Readonly<Record<string, unknown>>;
  readonly canonicalClaimsJson: Uint8Array;
};

/** One compact JWS signed by the client and submitted back to the server. */
export type SignedMandate = {
  readonly kind: SignableMandateKind;
  readonly jws: string;
};

/** Wire-shaped unsigned mandate before decoding `canonicalClaimsJson`. */
export type WireUnsignedMandate = {
  readonly kind: ProtoMandateKind | SignableMandateKind;
  readonly jwtType: string;
  readonly canonicalClaimsJson: Uint8Array;
};

/** Round-trips a `CreateSessionRequest` through binary protobuf encoding to verify schema wiring. */
export function roundTripCreateSessionRequest(
  checkoutId: string,
  cartMandateJws: string,
): {checkoutId: string; cartMandateJws: string} {
  const decoded = fromBinary(
    CreateSessionRequestSchema,
    toBinary(CreateSessionRequestSchema, create(CreateSessionRequestSchema, {checkoutId, cartMandateJws})),
  );
  return {checkoutId: decoded.checkoutId, cartMandateJws: decoded.cartMandateJws};
}
