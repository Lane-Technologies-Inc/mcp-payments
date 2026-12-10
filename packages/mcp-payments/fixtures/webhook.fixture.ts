import {createHash, createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {WebhookEventType} from '../src/definitions.js';

export const WEBHOOK_EVENTS = JSON.parse(readFileSync(new URL('./webhook-events.fixture.json', import.meta.url), 'utf8')) as Record<
  WebhookEventType | 'telemetry.otlp_logs',
  Record<string, unknown>
>;

export const EVENT_TIME = '2026-12-08T12:00:00.000Z';

export const secretOf = (seed: string): string => `whsec_${createHash('sha256').update(seed).digest('base64')}`;

export function envelopeOf(event: Record<string, unknown>, timestamp = EVENT_TIME): {type: unknown; timestamp: string; data: Record<string, unknown>} {
  const {event: type, ...data} = event;
  return {type, timestamp, data};
}

export function signatureOf(secret: string, id: string, timestampSec: number, rawBody: string): string {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestampSec}.${rawBody}`, 'utf8').digest('base64')}`;
}

export function signed(
  body: unknown,
  secret: string | readonly string[],
  opts: {id?: string; timestampSec?: number} = {},
): {rawBody: string; headers: Record<string, string>} {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
  const id = opts.id ?? 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
  const timestampSec = opts.timestampSec ?? Math.floor(Date.now() / 1000);
  const secrets = typeof secret === 'string' ? [secret] : secret;
  return {
    rawBody,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': String(timestampSec),
      'webhook-signature': secrets.map((s) => signatureOf(s, id, timestampSec, rawBody)).join(' '),
    },
  };
}
