import {fromJson, type JsonValue} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {MAX_TELEMETRY_EVENTS_PER_BATCH} from '../definitions.js';
import {webhooksThrough} from '../client/webhooks.js';
import {LogsDataSchema} from '@getonlane/mcp-payments-proto/opentelemetry/logs/v1';
import {verifyWebhook} from '../index.js';
import {verifyOtlpLogsWebhook} from './verify-webhook.js';
import type {TelemetryEventsEvent, TelemetryOtlpLogsEvent} from './events.js';
import type {ProcessorClients} from '../transport/connect.js';
import {envelopeOf, secretOf, signed as signedWith, WEBHOOK_EVENTS} from '../../fixtures/webhook.fixture.js';

const secret = secretOf('telemetry');
const otlpSecret = secretOf('otlp-endpoint');
const BATCH = WEBHOOK_EVENTS['telemetry.events'] as TelemetryEventsEvent;
const OTLP = WEBHOOK_EVENTS['telemetry.otlp_logs'] as unknown as TelemetryOtlpLogsEvent['body'];
const ID = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const signed = (batch: unknown) => ({...signedWith(envelopeOf(batch as Record<string, unknown>), secret), secret});
const signedLogs = (body: unknown, key = otlpSecret) => ({...signedWith(body, key), secret: otlpSecret});
const refusal = (verify: () => unknown): string => {
  try {
    verify();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected a refusal');
};
const withEvent = (i: number, patch: Record<string, unknown>) => ({...BATCH, events: BATCH.events.map((e, j) => (j === i ? {...e, ...patch} : e))});

function handlerOf() {
  const seen: unknown[] = [];
  const webhooks = webhooksThrough({} as ProcessorClients, {
    secret,
    on: {'telemetry.events': (batch, delivery) => void seen.push(batch, delivery)},
    otlpLogs: {secret: otlpSecret, handler: (logs) => void seen.push(logs)},
  });
  return {seen, webhooks};
}

describe('the telemetry.events webhook', () => {
  it('verifies a batch and hands the typed batch to its handler', async () => {
    const {seen, webhooks} = handlerOf();
    const {rawBody, headers} = signed(BATCH);
    expect(await webhooks.handle({rawBody, headers})).toEqual({status: 200});
    expect(seen).toEqual([BATCH, {id: ID, timestamp: '2026-12-08T12:00:00.000Z'}]);
  });

  it('drops a field that an event or a line does not name', () => {
    const extra = {...BATCH, events: BATCH.events.map((e) => ({...e, email: 'buyer@example.com', lines: e.lines.map((l) => ({...l, title: 'x'}))}))};
    expect(verifyWebhook(signed(extra))?.event).toEqual(BATCH);
  });

  it('refuses a batch over the maximum, an empty batch, a malformed event, a negative amount and a bad time', () => {
    const many = {...BATCH, events: Array.from({length: MAX_TELEMETRY_EVENTS_PER_BATCH + 1}, () => BATCH.events[1])};
    expect(verifyWebhook(signed({...BATCH, events: many.events.slice(1)}))?.event.event).toBe('telemetry.events');
    for (const body of [
      many,
      {...BATCH, events: []},
      withEvent(1, {type: 'payment.unknown'}),
      withEvent(1, {resource: 'not a url'}),
      withEvent(0, {lines: [{line_item_id: 'report', quantity: 0}]}),
      withEvent(0, {amount_cents: -1}),
      withEvent(0, {maximum_total_cents: 12.5}),
      withEvent(0, {occurred_at: '2026-12-08T12:00:00Z'}),
      withEvent(1, {refusal_code: 'not_found'}),
      withEvent(0, {buyer_id: 'buyer@example.com'}),
      {...BATCH, window_end: 1796731203},
      {...BATCH, dropped_count: -1},
    ]) {
      expect(refusal(() => verifyWebhook(signed(body)))).toMatch(/^Malformed telemetry\.events webhook payload: missing or invalid (events|window_end|dropped_count)$/);
    }
  });
});

describe('the telemetry.otlp_logs webhook', () => {
  it('verifies the OTLP document at its own endpoint and hands it with the webhook-id and the signed bytes to its handler', async () => {
    const {seen, webhooks} = handlerOf();
    const {rawBody, headers} = signedLogs(OTLP);
    expect(await webhooks.handleOtlpLogs({rawBody, headers})).toEqual({status: 200});
    expect(seen).toEqual([{id: ID, body: OTLP, raw_body: rawBody}]);
    expect(verifyOtlpLogsWebhook({rawBody, headers, secret: otlpSecret})).toEqual({id: ID, body: OTLP, raw_body: rawBody});
  });

  it('answers 400 and runs no handler for an OTLP delivery that fails the signature or the OTLP rules, and 500 when the handler throws', async () => {
    const {seen, webhooks} = handlerOf();
    expect(await webhooks.handleOtlpLogs(signedLogs(OTLP, secret))).toEqual({status: 400, error: 'No valid v1 signature in the webhook-signature header'});
    expect(await webhooks.handleOtlpLogs(signedLogs(envelopeOf(BATCH as unknown as Record<string, unknown>)))).toMatchObject({status: 400});
    expect(seen).toEqual([]);
    const failing = webhooksThrough({} as ProcessorClients, {secret, on: {}, otlpLogs: {secret: otlpSecret, handler: () => Promise.reject(new Error('collector down'))}});
    expect(await failing.handleOtlpLogs(signedLogs(OTLP))).toEqual({status: 500, error: 'collector down'});
  });

  it('throws a TypeError when the config has no otlpLogs endpoint', async () => {
    const webhooks = webhooksThrough({} as ProcessorClients, {secret, on: {}});
    await expect(webhooks.handleOtlpLogs(signedLogs(OTLP))).rejects.toThrow(TypeError);
  });

  it('keeps the OTLP/JSON rules in the sample, and the vendored LogsData schema reads it with no unknown field', () => {
    const keys = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(keys) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : []);
    expect(keys(OTLP).filter((k) => !/^[a-z][A-Za-z]*$/.test(k))).toEqual([]);
    const records = OTLP.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords));
    for (const r of records) {
      expect(r.timeUnixNano).toMatch(/^\d{19}$/);
      expect(Number.isInteger(r.severityNumber)).toBe(true);
      for (const a of r.attributes) expect(Object.keys(a.value)).toHaveLength(1);
    }
    expect(JSON.stringify(OTLP)).not.toMatch(/"intValue":\d|traceId|spanId/);
    const logs = fromJson(LogsDataSchema, OTLP as unknown as JsonValue);
    expect(logs.resourceLogs[0]!.scopeLogs[0]!.logRecords.map((r) => [r.timeUnixNano, r.severityNumber, r.eventName])).toEqual([
      [1796731200125000000n, 9, 'lane.payment.handoff'],
      [1796731203500000000n, 13, 'lane.payment.refused'],
    ]);
  });

  it('refuses a document that breaks the OTLP/JSON rules', () => {
    const record = OTLP.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
    const withRecord = (patch: Record<string, unknown>) => ({
      resourceLogs: [{...OTLP.resourceLogs[0], scopeLogs: [{...OTLP.resourceLogs[0]!.scopeLogs[0], logRecords: [{...record, ...patch}]}]}],
    });
    for (const body of [
      {resource_logs: OTLP.resourceLogs},
      withRecord({timeUnixNano: 1796731200125000000}),
      withRecord({severityNumber: 'SEVERITY_NUMBER_INFO'}),
      withRecord({body: {stringValue: 'a', intValue: '1'}}),
      withRecord({attributes: [{key: 'lane.request.duration_ms', value: {intValue: 42}}]}),
      {resourceLogs: [{...OTLP.resourceLogs[0], scopeLogs: [{...OTLP.resourceLogs[0]!.scopeLogs[0], logRecords: Array.from({length: MAX_TELEMETRY_EVENTS_PER_BATCH + 1}, () => record)}]}]},
    ]) {
      expect(refusal(() => verifyOtlpLogsWebhook(signedLogs(body)))).toMatch(/^Malformed telemetry\.otlp_logs webhook payload/);
    }
  });

  it('is not an event of the events endpoint: handle refuses the bare OTLP document and verifyOtlpLogsWebhook refuses an envelope', async () => {
    const {seen, webhooks} = handlerOf();
    const logs = signedWith(OTLP, secret);
    expect(await webhooks.handle(logs)).toEqual({status: 400, error: 'Webhook body is not a Standard Webhooks envelope: missing or invalid type'});
    expect(refusal(() => verifyOtlpLogsWebhook(signedLogs(envelopeOf(BATCH as unknown as Record<string, unknown>))))).toMatch(/^Malformed telemetry\.otlp_logs/);
    expect(seen).toEqual([]);
  });
});

describe('an event type that this SDK does not know', () => {
  it('answers null, and the handler 200', async () => {
    const {seen, webhooks} = handlerOf();
    const future = {type: 'telemetry.otlp_metrics', timestamp: '2026-12-08T12:00:00.000Z', data: {resourceMetrics: []}};
    expect(verifyWebhook({...signedWith(future, secret), secret})).toBeNull();
    expect(await webhooks.handle(signedWith(future, secret))).toEqual({status: 200});
    expect(seen).toEqual([]);
  });
});
