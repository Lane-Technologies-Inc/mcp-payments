import {ScalarType, type DescField} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {WEBHOOK_EVENT_TYPES} from '../definitions.js';
import {WebhookEventSchema, TelemetryEventSchema, TelemetryLineSchema} from '@getonlane/mcp-payments-proto/webhook/v1';
import {LogsDataSchema} from '@getonlane/mcp-payments-proto/opentelemetry/logs/v1';
import {TELEMETRY_FIELDS, webhookEventOf, type BodyEventType} from './events.js';
import {cancellationSourceCodec, disputeSourceCodec, refusalCodeCodec, telemetryEventTypeCodec} from '../lib/proto.js';
import {WEBHOOK_EVENTS} from '../../fixtures/webhook.fixture.js';

const WEBHOOK_ENUM_VALUES: Record<string, readonly string[]> = {
  CancellationSource: cancellationSourceCodec.values,
  DisputeSource: disputeSourceCodec.values,
  RefusalCode: refusalCodeCodec.values,
  TelemetryEventType: telemetryEventTypeCodec.values,
};

const members = WebhookEventSchema.oneofs.find((o) => o.name === 'event')!.fields;
const pairs = members.map((m) => [WEBHOOK_EVENT_TYPES.find((n) => n.replaceAll('.', '_') === m.name) as BodyEventType, m] as const);

function bad(f: DescField): unknown[] {
  if (f.message?.typeName === 'google.protobuf.Timestamp') return ['2026-12-08T12:00:00Z', 1796731200];
  if (f.enum) return ['not-a-value', 1];
  if (f.scalar === ScalarType.INT64) return [-1, 1.5, '100'];
  if (f.scalar === ScalarType.UINT32 || f.scalar === ScalarType.INT32) return [-1, 1.5, '7'];
  return [''];
}

describe('the proto webhook contract and the SDK events', () => {
  it('pair each oneof member of WebhookEvent with one SDK event name, in order', () => {
    expect(WebhookEventSchema.fields.every((f) => f.oneof?.name === 'event')).toBe(true);
    expect(members.map((m) => m.name)).toEqual(WEBHOOK_EVENT_TYPES.map((n) => n.replaceAll('.', '_')));
  });

  it.each(pairs.map(([name, m]) => [name, m] as const))('%s: the SDK answers exactly the proto fields, in proto order', (name, m) => {
    const fields = m.message!.fields.map((f) => f.name);
    expect(Object.keys(WEBHOOK_EVENTS[name])).toEqual(['event', ...fields]);
    expect(Object.keys(webhookEventOf(name, {...WEBHOOK_EVENTS[name], extra: 'x'}))).toEqual(['event', ...fields]);
  });

  it.each(pairs.map(([name, m]) => [name, m] as const))('%s: a proto optional field is optional, and every other field is required', (name, m) => {
    for (const f of m.message!.fields) {
      const rest = Object.fromEntries(Object.entries(WEBHOOK_EVENTS[name]).filter(([k]) => k !== f.name));
      if (f.proto.proto3Optional) expect(() => webhookEventOf(name, rest), f.name).not.toThrow();
      else expect(() => webhookEventOf(name, rest), f.name).toThrow(`missing or invalid ${f.name}`);
    }
  });

  it.each(pairs.map(([name, m]) => [name, m] as const))('%s: a Timestamp is an Instant, an int64 is cents and an enum is a registry value', (name, m) => {
    for (const f of m.message!.fields) {
      if (f.enum) expect(WEBHOOK_ENUM_VALUES[f.enum.name], f.name).toContain(WEBHOOK_EVENTS[name][f.name]);
      for (const value of bad(f)) {
        expect(() => webhookEventOf(name, {...WEBHOOK_EVENTS[name], [f.name]: value}), `${f.name}=${String(value)}`).toThrow(`missing or invalid ${f.name}`);
      }
    }
  });

  it('telemetry.otlp_logs is no member of the envelope: its number and name are reserved, and its body is the OTLP/JSON of LogsData', () => {
    expect(WebhookEventSchema.proto.reservedRange.map((r) => [r.start, r.end])).toEqual([[12, 13]]);
    expect(WebhookEventSchema.proto.reservedName).toEqual(['telemetry_otlp_logs']);
    expect(Object.keys(WEBHOOK_EVENTS['telemetry.otlp_logs'])).toEqual(LogsDataSchema.fields.map((f) => f.jsonName));
  });

  it.each([
    ['TelemetryEvent', TelemetryEventSchema, TELEMETRY_FIELDS.event, WEBHOOK_EVENTS['telemetry.events'].events as Record<string, unknown>[]],
    ['TelemetryLine', TelemetryLineSchema, TELEMETRY_FIELDS.line, (WEBHOOK_EVENTS['telemetry.events'].events as {lines: Record<string, unknown>[]}[])[0]!.lines],
  ] as const)('%s: the SDK checks exactly the proto fields in proto order, optional as proto optional, with the value rules', (_, schema, fields, samples) => {
    expect(Object.keys(fields)).toEqual(schema.fields.map((f) => f.name));
    const full: Record<string, unknown> = Object.assign({}, ...samples);
    for (const f of schema.fields) {
      const check = fields[f.name]!;
      expect(check(full[f.name]), f.name).toBe(true);
      expect(check(undefined), f.name).toBe(Boolean(f.proto.proto3Optional));
      if (f.enum) expect(WEBHOOK_ENUM_VALUES[f.enum.name], f.name).toContain(full[f.name]);
      if (f.fieldKind === 'scalar' || f.message?.typeName === 'google.protobuf.Timestamp' || f.enum) {
        for (const value of bad(f)) expect(check(value), `${f.name}=${String(value)}`).toBe(false);
      }
    }
  });
});
