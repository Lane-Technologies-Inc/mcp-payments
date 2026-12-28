import {describe, expect, it} from 'vitest';
import {verifyWebhook, type WebhookEvent, type VerifiedWebhook} from '../index.js';
import type {DisputeEvidenceRequestedEvent} from './events.js';
import {envelopeOf, EVENT_TIME, secretOf, signatureOf, signed, WEBHOOK_EVENTS} from '../../fixtures/webhook.fixture.js';

const secret = secretOf('verify');
const other = secretOf('other');
const NOW_SEC = 1_796_731_200;
const now = () => NOW_SEC * 1000;
const ID = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const dispute = envelopeOf(WEBHOOK_EVENTS['dispute.evidence_requested']);
const delivery = (body: unknown = dispute, opts: {secret?: string | readonly string[]; id?: string; timestampSec?: number} = {}) =>
  signed(body, opts.secret ?? secret, {id: opts.id ?? ID, timestampSec: opts.timestampSec ?? NOW_SEC});

async function refusal(input: Parameters<typeof verifyWebhook>[0]): Promise<Error> {
  try {
    await verifyWebhook(input);
  } catch (err) {
    const message = (err as Error).message;
    for (const s of [secret, secret.slice(6), other.slice(6), input.rawBody, 'dsp_3f9a1c7e2b40', 'secret-reason-text']) expect(message).not.toContain(s);
    for (const sig of String((input.headers as Record<string, unknown>)['webhook-signature'] ?? '').split(' ')) {
      if (sig.length > 8) expect(message).not.toContain(sig.slice(3));
    }
    return err as Error;
  }
  throw new Error('expected a refusal');
}

describe('verifyWebhook', () => {
  it.each(Object.keys(WEBHOOK_EVENTS) as (keyof typeof WEBHOOK_EVENTS)[])(
    'unwraps the %s envelope into the typed event, with the webhook-id and the event time',
    async (name) => {
      const verified: VerifiedWebhook | null = await verifyWebhook({...delivery(envelopeOf(WEBHOOK_EVENTS[name])), secret, now});
      expect(verified).toEqual({id: ID, timestamp: EVENT_TIME, event: WEBHOOK_EVENTS[name]});
    },
  );

  it('narrows on event to the fields of one event', async () => {
    const event: WebhookEvent | undefined = (await verifyWebhook({...delivery(), secret, now}))?.event;
    if (event?.event !== 'dispute.evidence_requested') throw new Error('expected an evidence request');
    const request: DisputeEvidenceRequestedEvent = event;
    expect(request.amount_cents).toBe(700);
  });

  it('reads the headers from a Fetch Headers or from a record in any letter case, and refuses a header sent twice', async () => {
    const {rawBody, headers} = delivery();
    expect((await verifyWebhook({rawBody, headers: new Headers(headers), secret, now}))?.id).toBe(ID);
    const upper = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toUpperCase(), v]));
    expect((await verifyWebhook({rawBody, headers: upper, secret, now}))?.id).toBe(ID);
    expect((await verifyWebhook({rawBody, headers: {...headers, 'webhook-id': [ID]}, secret, now}))?.id).toBe(ID);
    expect((await refusal({rawBody, headers: {...headers, 'webhook-id': [ID, 'msg_other']}, secret, now})).message).toBe('The webhook-id header appears more than once');
  });

  it('verifies the symmetric test vector of the Standard Webhooks reference library, then reads the body', async () => {
    const vector = {
      rawBody: '{"test": 2432232314}',
      headers: {'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek', 'webhook-timestamp': '1614265330', 'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='},
      secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      now: () => 1614265330 * 1000,
    };
    expect(signatureOf(vector.secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, vector.rawBody)).toBe(vector.headers['webhook-signature']);
    await expect(verifyWebhook(vector)).rejects.toThrow('Webhook body is not a Standard Webhooks envelope: missing or invalid type');
    const tampered = {...vector, headers: {...vector.headers, 'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OF='}};
    await expect(verifyWebhook(tampered)).rejects.toThrow('No valid v1 signature in the webhook-signature header');
  });

  it('accepts any one valid v1 signature among several, and ignores a signature of another version', async () => {
    const {rawBody, headers} = delivery(dispute, {secret: [other, secret]});
    expect((await verifyWebhook({rawBody, headers, secret, now}))?.id).toBe(ID);
    const mixed = `v1a,abc v2a,${'A'.repeat(88)} v1,!!! ${headers['webhook-signature']}`;
    expect((await verifyWebhook({rawBody, headers: {...headers, 'webhook-signature': mixed}, secret, now}))?.id).toBe(ID);
    const unknown = {...headers, 'webhook-signature': `v2a,${'A'.repeat(88)}`};
    expect((await refusal({rawBody, headers: unknown, secret, now})).message).toBe('No valid v1 signature in the webhook-signature header');
  });

  it('accepts a delivery signed with any one of several secrets, for rotation', async () => {
    const d = delivery(dispute, {secret: other});
    expect((await verifyWebhook({...d, secret: [secret, other], now}))?.id).toBe(ID);
    expect((await refusal({...d, secret: [secret], now})).message).toBe('No valid v1 signature in the webhook-signature header');
  });

  it('refuses a tampered body, a tampered id, a tampered timestamp and another secret', async () => {
    const d = delivery();
    expect((await refusal({...d, rawBody: d.rawBody.replace('700', '9999'), secret, now})).message).toBe('No valid v1 signature in the webhook-signature header');
    expect((await refusal({...d, headers: {...d.headers, 'webhook-id': 'msg_other'}, secret, now})).message).toBe('No valid v1 signature in the webhook-signature header');
    expect((await refusal({...d, headers: {...d.headers, 'webhook-timestamp': String(NOW_SEC + 1)}, secret, now})).message).toBe(
      'No valid v1 signature in the webhook-signature header',
    );
    expect((await refusal({...delivery(dispute, {secret: other}), secret, now})).message).toBe('No valid v1 signature in the webhook-signature header');
  });

  it('names each missing header', async () => {
    const d = delivery();
    for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      const headers = Object.fromEntries(Object.entries(d.headers).filter(([k]) => k !== name));
      expect((await refusal({...d, headers, secret, now})).message).toBe(`Missing ${name} header`);
      expect((await refusal({...d, headers: {...d.headers, [name]: ' '}, secret, now})).message).toBe(`Missing ${name} header`);
    }
  });

  it('refuses a timestamp more than five minutes from the clock, either way, and one that is not integer seconds', async () => {
    expect((await verifyWebhook({...delivery(dispute, {timestampSec: NOW_SEC - 300}), secret, now}))?.id).toBe(ID);
    expect((await verifyWebhook({...delivery(dispute, {timestampSec: NOW_SEC + 300}), secret, now}))?.id).toBe(ID);
    expect((await refusal({...delivery(dispute, {timestampSec: NOW_SEC - 301}), secret, now})).message).toBe('The webhook-timestamp is more than 300 seconds old');
    expect((await refusal({...delivery(dispute, {timestampSec: NOW_SEC + 301}), secret, now})).message).toBe('The webhook-timestamp is more than 300 seconds in the future');
    const d = delivery();
    for (const t of ['1796731200.5', '-1796731200', 'abc', '1e9']) {
      expect((await refusal({...d, headers: {...d.headers, 'webhook-timestamp': t}, secret, now})).message).toBe('Malformed webhook-timestamp header');
    }
  });

  it('checks the timestamp and the signature before it reads the body', async () => {
    const stale = delivery('{"type":', {timestampSec: NOW_SEC - 600});
    expect((await refusal({...stale, secret, now})).message).toMatch(/old/);
    expect((await refusal({...delivery('{"type":', {secret: other}), secret, now})).message).toMatch(/signature/);
    expect((await refusal({...delivery('{"type":'), secret, now})).message).toBe('Webhook body is not JSON');
  });

  it('refuses a body that is not the Standard Webhooks envelope, and names the field', async () => {
    const {event: _e, ...fields} = WEBHOOK_EVENTS['dispute.evidence_requested'];
    for (const [body, field] of [
      [WEBHOOK_EVENTS['dispute.evidence_requested'], 'type'],
      [{...dispute, type: ''}, 'type'],
      [{...dispute, type: 42}, 'type'],
      [{...dispute, timestamp: '2026-12-08T12:00:00Z'}, 'timestamp'],
      [{...dispute, timestamp: 1796731200}, 'timestamp'],
      [{...dispute, data: [fields]}, 'data'],
      [{type: 'dispute.evidence_requested', timestamp: EVENT_TIME, ...fields}, 'data'],
      [[dispute], 'type'],
    ] as const) {
      expect((await refusal({...delivery(body), secret, now})).message).toBe(`Webhook body is not a Standard Webhooks envelope: missing or invalid ${field}`);
    }
  });

  it('answers null for a correctly signed event type that this SDK version does not know, including console-only telemetry webhooks', async () => {
    const body = {type: 'dispute.resolved', timestamp: EVENT_TIME, data: {dispute_id: 'dsp_3f9a1c7e2b40', outcome: 'won'}};
    expect(await verifyWebhook({...delivery(body), secret, now})).toBeNull();
    expect(await verifyWebhook({...delivery({...body, type: 'telemetry.events'}), secret, now})).toBeNull();
    expect(await verifyWebhook({...delivery({...body, type: 'telemetry.otlp_logs'}), secret, now})).toBeNull();
    expect((await refusal({...delivery(body, {secret: other}), secret, now})).message).toMatch(/signature/);
    expect((await refusal({...delivery({...body, timestamp: 'yesterday'}), secret, now})).message).toMatch(/timestamp/);
  });

  it('refuses a known event without a required field, and names the field but no value', async () => {
    const {amount_cents: _a, ...rest} = dispute.data;
    const err = await refusal({...delivery({...dispute, data: {...rest, reason: 'secret-reason-text'}}), secret, now});
    expect(err.message).toBe('Malformed dispute.evidence_requested webhook payload: missing or invalid amount_cents');
  });

  it('throws a TypeError, without the secret, for a secret that is not whsec_ and the base64 of 24 to 64 bytes', async () => {
    const d = delivery();
    for (const bad of [secret.slice(6), 'whsec_', 'whsec_test', `whsec_${Buffer.alloc(23).toString('base64')}`, `whsec_${Buffer.alloc(65).toString('base64')}`, `${secret}!`, `whsk_${secret.slice(6)}`]) {
      let err: unknown;
      try {
        await verifyWebhook({...d, secret: bad, now});
      } catch (e) {
        err = e;
      }
      expect(err, bad).toBeInstanceOf(TypeError);
      expect((err as Error).message).toBe('A webhook secret is whsec_ followed by the base64 of 24 to 64 random bytes');
      if (bad.length > 8) expect((err as Error).message).not.toContain(bad.slice(6));
    }
    await expect(verifyWebhook({...d, secret: [], now})).rejects.toThrow(TypeError);
    await expect(verifyWebhook({...d, secret: [secret, 'whsec_test'], now})).rejects.toThrow(TypeError);
    for (const bytes of [24, 64]) {
      const edge = `whsec_${Buffer.alloc(bytes, 7).toString('base64')}`;
      expect((await verifyWebhook({...delivery(dispute, {secret: edge}), secret: edge, now}))?.id).toBe(ID);
    }
  });

  it('caps webhook-signature token count, signature header length, and raw body size before HMAC work', async () => {
    const valid = delivery();
    const validSig = valid.headers['webhook-signature']!;
    const decoy = 'v1,' + Buffer.alloc(32, 1).toString('base64');

    const sixteen = Array.from({length: 15}, () => decoy).concat(validSig).join(' ');
    expect((await verifyWebhook({...valid, headers: {...valid.headers, 'webhook-signature': sixteen}, secret, now}))?.id).toBe(ID);

    const seventeen = Array.from({length: 16}, () => decoy).concat(validSig).join(' ');
    expect((await refusal({...valid, headers: {...valid.headers, 'webhook-signature': seventeen}, secret, now})).message).toMatch(/exceeds 16 signatures/i);

    const hugeHeader = `v1,${'A'.repeat(4096)}`;
    expect((await refusal({...valid, headers: {...valid.headers, 'webhook-signature': hugeHeader}, secret, now})).message).toMatch(/exceeds 16 signatures/i);

    const hugeBody = 'a'.repeat(1024 * 1024 + 1);
    expect((await refusal({...valid, rawBody: hugeBody, secret, now})).message).toMatch(/exceeds 1048576 bytes/i);
  });
});
