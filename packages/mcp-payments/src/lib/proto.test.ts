import {create, fromBinary, fromJson, toBinary, toJson} from '@bufbuild/protobuf';
import {StructSchema, TimestampSchema, timestampFromMs} from '@bufbuild/protobuf/wkt';
import {BuyerField, MandateKind, RecurrenceFrequency, RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  AttributionStatus as ProtoAttributionStatus,
  BuyerCheckoutStatus as ProtoBuyerCheckoutStatus,
  BuyerIdentitiesSort as ProtoBuyerIdentitiesSort,
  CatalogSyncMode as ProtoCatalogSyncMode,
  CheckoutSessionStatus as ProtoCheckoutSessionStatus,
  CheckoutState as ProtoCheckoutState,
  CloseStatus as ProtoCloseStatus,
  DisputeEvidenceStatus as ProtoDisputeEvidenceStatus,
  DisputeFileContentType as ProtoDisputeFileContentType,
  PaymentMethodRail as ProtoPaymentMethodRail,
  SavePaymentMethodMode as ProtoSavePaymentMethodMode,
  SubscriptionStatus as ProtoSubscriptionStatus,
  VaultedCardChargeMode as ProtoVaultedCardChargeMode,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {CancellationSource, DisputeSource, TelemetryEventType} from '@getonlane/mcp-payments-proto/webhook/v1';
import {describe, expect, it} from 'vitest';
import {
  AP2_ERROR_CODES,
  WireError,
  attributionStatusCodec,
  buyerCheckoutStatusCodec,
  buyerFieldCodec,
  buyerIdentitiesSortCodec,
  cancellationSourceCodec,
  catalogSyncModeCodec,
  centsFromProto,
  centsToProto,
  checkoutSessionStatusCodec,
  checkoutStateCodec,
  closeStatusCodec,
  disputeEvidenceStatusCodec,
  disputeFileContentTypeCodec,
  disputeSourceCodec,
  instantFromProto,
  instantToProto,
  jsonObject,
  mandateKindCodec,
  paymentMethodRailCodec,
  present,
  recurrenceFrequencyCodec,
  refusalCodeCodec,
  savePaymentMethodCodec,
  subscriptionStatusCodec,
  telemetryEventTypeCodec,
  vaultedCardChargeModeCodec,
} from './proto.js';

describe('cents on the wire', () => {
  it('round trips a safe integer through bigint', () => {
    for (const cents of [0, 1, 1500, -42, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
      expect(centsFromProto(centsToProto(cents, 'amount_cents'), 'amount_cents')).toBe(cents);
    }
  });

  it('refuses a number that is not a safe integer, in both directions', () => {
    for (const cents of [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => centsToProto(cents, 'amount_cents')).toThrow(WireError);
    }
    expect(() => centsFromProto(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 'amount_cents')).toThrow(/amount_cents/);
    expect(() => centsFromProto(BigInt(Number.MIN_SAFE_INTEGER) - 1n, 'amount_cents')).toThrow(WireError);
  });

  it('answers a WireError as the invalid_request code', () => {
    const err = (() => {
      try {
        centsToProto(0.5, 'quote_cents');
      } catch (e) {
        return e as WireError;
      }
      return null;
    })();
    expect([err instanceof RangeError, err?.code, err?.message]).toEqual([true, 'invalid_request', expect.stringContaining('quote_cents')]);
  });
});

describe('an Instant on the wire', () => {
  it('round trips through a Timestamp and its binary form', () => {
    for (const instant of ['2026-10-14T18:00:00.000Z', '1970-01-01T00:00:00.000Z', '1969-12-31T23:59:59.999Z', '9999-12-31T23:59:59.999Z']) {
      const bytes = toBinary(TimestampSchema, create(TimestampSchema, instantToProto(instant, 'at')));
      expect(instantFromProto(fromBinary(TimestampSchema, bytes), 'at')).toBe(instant);
    }
  });

  it('refuses text that is not an Instant', () => {
    for (const text of ['2026-10-14T18:00:00Z', '2026-10-14T18:00:00.000+00:00', '2026-10-14t18:00:00.000z', '2026-02-30T00:00:00.000Z', 'soon']) {
      expect(() => instantToProto(text, 'updated_at')).toThrow(WireError);
    }
  });

  it('refuses an absent Timestamp, a fraction of a millisecond and a time outside the Instant years', () => {
    expect(() => instantFromProto(undefined, 'updated_at')).toThrow(/updated_at/);
    expect(() => instantFromProto(create(TimestampSchema, {seconds: 1n, nanos: 1}), 'at')).toThrow(WireError);
    expect(() => instantFromProto(create(TimestampSchema, {seconds: 1n, nanos: -1_000_000}), 'at')).toThrow(WireError);
    expect(() => instantFromProto(timestampFromMs(Date.UTC(10_000, 0, 1)), 'at')).toThrow(WireError);
    expect(() => instantFromProto(create(TimestampSchema, {seconds: 10n ** 18n}), 'at')).toThrow(WireError);
  });
});

describe('JSON and required fields on the wire', () => {
  it('round trips a JSON object through a Struct, and drops undefined members', () => {
    const value = {'com.acme/v1': {seats: 3, tags: ['a', null, true], nested: {deep: [{x: 1.5}]}}, empty: {}, gone: undefined};
    const bytes = toBinary(StructSchema, fromJson(StructSchema, jsonObject(value, 'extensions')));
    expect(toJson(StructSchema, fromBinary(StructSchema, bytes))).toEqual({'com.acme/v1': {seats: 3, tags: ['a', null, true], nested: {deep: [{x: 1.5}]}}, empty: {}});
  });

  it('refuses a number that JSON cannot carry', () => {
    expect(() => jsonObject({n: Number.NaN}, 'extensions')).toThrow(/extensions/);
    expect(() => jsonObject({n: Number.POSITIVE_INFINITY}, 'claims')).toThrow(WireError);
  });

  it('throws WireError when present receives undefined', () => {
    expect(present('ok', 'field')).toBe('ok');
    expect(() => present(undefined, 'required_field')).toThrow(WireError);
    expect(() => present(undefined, 'required_field')).toThrow(/required_field/);
  });
});

describe('proto enum codecs', () => {
  type AnyCodec = {
    readonly values: readonly string[];
    readonly fromProto: (value: number, field: string) => string;
    readonly toProto: (value: never, field?: string) => number;
  };
  const CODECS: ReadonlyArray<readonly [string, Record<string, string | number>, AnyCodec]> = [
    ['RefusalCode', RefusalCode, refusalCodeCodec],
    ['BuyerField', BuyerField, buyerFieldCodec],
    ['MandateKind', MandateKind, mandateKindCodec],
    ['RecurrenceFrequency', RecurrenceFrequency, recurrenceFrequencyCodec],
    ['CatalogSyncMode', ProtoCatalogSyncMode, catalogSyncModeCodec],
    ['CheckoutState', ProtoCheckoutState, checkoutStateCodec],
    ['CheckoutSessionStatus', ProtoCheckoutSessionStatus, checkoutSessionStatusCodec],
    ['SubscriptionStatus', ProtoSubscriptionStatus, subscriptionStatusCodec],
    ['PaymentMethodRail', ProtoPaymentMethodRail, paymentMethodRailCodec],
    ['SavePaymentMethodMode', ProtoSavePaymentMethodMode, savePaymentMethodCodec],
    ['VaultedCardChargeMode', ProtoVaultedCardChargeMode, vaultedCardChargeModeCodec],
    ['CloseStatus', ProtoCloseStatus, closeStatusCodec],
    ['BuyerIdentitiesSort', ProtoBuyerIdentitiesSort, buyerIdentitiesSortCodec],
    ['BuyerCheckoutStatus', ProtoBuyerCheckoutStatus, buyerCheckoutStatusCodec],
    ['DisputeEvidenceStatus', ProtoDisputeEvidenceStatus, disputeEvidenceStatusCodec],
    ['AttributionStatus', ProtoAttributionStatus, attributionStatusCodec],
    ['DisputeFileContentType', ProtoDisputeFileContentType, disputeFileContentTypeCodec],
    ['DisputeSource', DisputeSource, disputeSourceCodec],
    ['CancellationSource', CancellationSource, cancellationSourceCodec],
    ['TelemetryEventType', TelemetryEventType, telemetryEventTypeCodec],
  ];

  it.each(CODECS)('%s covers every non-zero generated enum value and rejects UNSPECIFIED and unknown values', (_name, protoObj, codec) => {
    const numbers = Object.values(protoObj).filter((v): v is number => typeof v === 'number' && v !== 0);
    expect(numbers).toHaveLength(codec.values.length);
    for (const n of numbers) {
      const s = codec.fromProto(n, 'field');
      expect((codec.toProto as (value: string, field?: string) => number)(s, 'field')).toBe(n);
    }
    expect(() => codec.fromProto(0, 'field')).toThrow(WireError);
    expect(() => codec.fromProto(999, 'field')).toThrow(WireError);
    expect(() => (codec.toProto as (value: string, field?: string) => number)('not_a_value', 'field')).toThrow(WireError);
  });

  it('derives AP2_ERROR_CODES by excluding request error codes from RefusalCode', () => {
    expect(AP2_ERROR_CODES).not.toContain('invalid_request');
    expect(AP2_ERROR_CODES).not.toContain('not_found');
    expect(AP2_ERROR_CODES).toContain('ap2_cart_frozen');
  });
});
