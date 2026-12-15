import {ScalarType, type DescField} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {WEBHOOK_EVENT_TYPES, type WebhookEventType} from '../definitions.js';
import {WebhookEventSchema} from '@getonlane/mcp-payments-proto/webhook/v1';
import {webhookEventOf} from './events.js';
import {cancellationSourceCodec, disputeSourceCodec, refusalCodeCodec} from '../lib/proto.js';
import {WEBHOOK_EVENTS} from '../../fixtures/webhook.fixture.js';

const WEBHOOK_ENUM_VALUES: Record<string, readonly string[]> = {
  CancellationSource: cancellationSourceCodec.values,
  DisputeSource: disputeSourceCodec.values,
  RefusalCode: refusalCodeCodec.values,
};

const CONSOLE_ONLY_PROTO_MEMBERS = new Set(['telemetry_events']);
const members = WebhookEventSchema.oneofs
  .find((o) => o.name === 'event')!
  .fields.filter((m) => !CONSOLE_ONLY_PROTO_MEMBERS.has(m.name));
const pairs = members.map((m) => [WEBHOOK_EVENT_TYPES.find((n) => n.replaceAll('.', '_') === m.name) as WebhookEventType, m] as const);

function bad(f: DescField): unknown[] {
  if (f.message?.typeName === 'google.protobuf.Timestamp') return ['2026-12-08T12:00:00Z', 1796731200];
  if (f.enum) return ['not-a-value', 1];
  if (f.scalar === ScalarType.INT64) return [-1, 1.5, '100'];
  if (f.scalar === ScalarType.UINT32 || f.scalar === ScalarType.INT32) return [-1, 1.5, '7'];
  return [''];
}

describe('the proto webhook contract and the SDK events', () => {
  it('pair each non-telemetry oneof member of WebhookEvent with one SDK event name, in order', () => {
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
});
