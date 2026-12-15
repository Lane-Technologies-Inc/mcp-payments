import {describe, expect, it} from 'vitest';
import {WEBHOOK_EVENT_TYPES, type WebhookEventType} from '../definitions.js';
import {webhookEventOf} from './events.js';
import {WEBHOOK_EVENTS} from '../../fixtures/webhook.fixture.js';

const REQUIRED = {
  'dispute.evidence_requested': ['dispute_id', 'checkout_id', 'payment_id', 'payment_mandate_id', 'cart_hash', 'source', 'reason', 'amount_cents', 'currency', 'respond_by', 'submit_evidence_url'],
  'hold.reauthorization_requested': ['checkout_id', 'reauth_checkout_id', 'approval_url', 'accrued_cents', 'hold_limit_cents', 'requested_cents', 'suggested_hold_limit_cents'],
  'mandate.approved': ['checkout_id', 'quote_id', 'payment_mandate_id', 'payment_id', 'cart_hash', 'maximum_total_cents', 'currency', 'approved_at'],
  'mandate.declined': ['checkout_id', 'quote_id', 'cart_hash', 'declined_at'],
  'mandate.expired': ['checkout_id', 'quote_id', 'cart_hash', 'expired_at'],
  'mandate.cancelled': ['checkout_id', 'quote_id', 'cart_hash', 'cancelled_by', 'cancelled_at'],
  'mandate.reauthorized': ['checkout_id', 'quote_id', 'cart_hash', 'payment_mandate_id', 'supersedes_payment_mandate_id', 'maximum_total_cents', 'currency', 'reauthorized_at'],
  'mandate.revoked': ['checkout_id', 'quote_id', 'cart_hash', 'payment_mandate_id', 'recorded_cents', 'currency', 'revoked_at'],
  'subscription.paused': ['checkout_id', 'line_item_id', 'payment_mandate_id', 'paid_through', 'paused_at'],
  'subscription.resumed': ['checkout_id', 'line_item_id', 'payment_mandate_id', 'paid_through', 'resumed_at'],
  'subscription.cancelled': ['checkout_id', 'line_item_id', 'payment_mandate_id', 'cancelled_by', 'paid_through', 'cancelled_at'],
  'settlement.succeeded': ['checkout_id', 'order_id', 'payment_mandate_id', 'payment_id', 'cart_hash', 'amount_cents', 'currency', 'settled_at'],
  'settlement.failed': ['checkout_id', 'order_id', 'payment_mandate_id', 'cart_hash', 'amount_cents', 'currency', 'failure_code', 'failed_at'],
} as const;

const OPTIONAL: Partial<Record<WebhookEventType, readonly string[]>> = {
  'dispute.evidence_requested': ['order_id', 'committed_proof_hash'],
  'mandate.approved': ['customer_id', 'buyer_id'],
  'mandate.expired': ['payment_mandate_id'],
  'mandate.cancelled': ['payment_mandate_id', 'payment_id', 'reason'],
  'mandate.revoked': ['reason'],
  'subscription.cancelled': ['reason'],
  'settlement.succeeded': ['quote_id', 'customer_id', 'buyer_id', 'payment_receipt_jws'],
  'settlement.failed': ['quote_id', 'payment_id', 'failure_message', 'customer_id', 'buyer_id', 'payment_receipt_jws'],
};

const BODY: readonly WebhookEventType[] = WEBHOOK_EVENT_TYPES;
const LIFECYCLE = BODY.filter((name) => name.startsWith('mandate.') || name.startsWith('subscription.'));

describe('the webhook events', () => {
  it('cover every event name and exclude telemetry webhooks', () => {
    expect(Object.keys(WEBHOOK_EVENTS)).toEqual([...WEBHOOK_EVENT_TYPES]);
    expect(WEBHOOK_EVENT_TYPES as readonly string[]).not.toContain('telemetry.events');
    expect(WEBHOOK_EVENT_TYPES as readonly string[]).not.toContain('telemetry.otlp_logs');
  });

  it.each(BODY)('accept the exact snake_case %s payload that the sender builds', (name) => {
    expect(webhookEventOf(name, WEBHOOK_EVENTS[name])).toEqual(WEBHOOK_EVENTS[name]);
  });

  it.each(BODY)('refuse a %s payload without a required field, and name the field', (name) => {
    for (const field of REQUIRED[name]) {
      const {[field]: _dropped, ...rest} = WEBHOOK_EVENTS[name] as Record<string, unknown>;
      expect(() => webhookEventOf(name, rest), field).toThrow(`Malformed ${name} webhook payload: missing or invalid ${field}`);
    }
  });

  it.each(BODY)('name every field of the %s sample as required or optional', (name) => {
    const fields = Object.keys(WEBHOOK_EVENTS[name]).filter((k) => k !== 'event');
    expect([...REQUIRED[name], ...(OPTIONAL[name] ?? [])].sort()).toEqual(fields.sort());
  });

  it.each(BODY)('accept a %s payload without its optional fields', (name) => {
    const rest = Object.fromEntries(Object.entries(WEBHOOK_EVENTS[name]).filter(([k]) => !(OPTIONAL[name] ?? []).includes(k)));
    expect(webhookEventOf(name, rest)).toEqual(rest);
  });

  it.each(LIFECYCLE)('refuse a %s payload with a time that is not an Instant, a negative or fractional amount, an unknown canceller or a bad hash', (name) => {
    const base = WEBHOOK_EVENTS[name];
    const patches = Object.keys(base).flatMap((k): Record<string, unknown>[] => {
      if (k.endsWith('_at') || k === 'paid_through') return [{[k]: '2026-12-08T12:00:00Z'}, {[k]: '2026-02-30T12:00:00.000Z'}, {[k]: 1796731200}];
      if (k.endsWith('_cents')) return [{[k]: -1}, {[k]: 1.5}, {[k]: '4800'}];
      if (k === 'cancelled_by') return [{[k]: 'operator'}, {[k]: 'BUYER'}];
      if (k === 'cart_hash' || k === 'buyer_id') return [{[k]: `sha256:${'A'.repeat(64)}`}, {[k]: 'sha256:abc'}];
      if (k === 'currency') return [{[k]: 'EUR'}];
      if (k.endsWith('_id') || k === 'reason') return [{[k]: ''}, {[k]: 7}];
      return [];
    });
    expect(patches.length).toBeGreaterThan(5);
    for (const patch of patches) {
      expect(() => webhookEventOf(name, {...base, ...patch}), JSON.stringify(patch)).toThrow(`Malformed ${name} webhook payload: missing or invalid ${Object.keys(patch)[0]}`);
    }
  });

  it.each(['mandate.cancelled', 'subscription.cancelled'] as const)('accept every canceller of %s', (name) => {
    for (const by of ['buyer', 'merchant', 'processor']) {
      expect(webhookEventOf(name, {...WEBHOOK_EVENTS[name], cancelled_by: by})).toMatchObject({cancelled_by: by});
    }
  });

  it('accept an evidence request without the optional order id and committed proof hash', () => {
    const {order_id: _o, committed_proof_hash: _c, ...rest} = WEBHOOK_EVENTS['dispute.evidence_requested'];
    expect(webhookEventOf('dispute.evidence_requested', rest)).toEqual(rest);
  });

  it('refuse a time that is not an Instant, an amount that is not integer cents, a currency other than USD and a bad proof hash', () => {
    const base = WEBHOOK_EVENTS['dispute.evidence_requested'];
    for (const patch of [
      {respond_by: '2026-12-14T18:00:00Z'},
      {respond_by: '2026-02-30T18:00:00.000Z'},
      {amount_cents: 7.5},
      {amount_cents: -1},
      {currency: 'EUR'},
      {source: 'chargeback'},
      {submit_evidence_url: 'not a url'},
      {committed_proof_hash: `sha256:${'A'.repeat(64)}`},
    ]) {
      expect(() => webhookEventOf('dispute.evidence_requested', {...base, ...patch}), JSON.stringify(patch)).toThrow(Object.keys(patch)[0]);
    }
  });

  it('names every bad field in the order of the event, and never a value', () => {
    const base = WEBHOOK_EVENTS['dispute.evidence_requested'];
    const thrown = (() => {
      try {
        webhookEventOf('dispute.evidence_requested', {...base, reason: '', amount_cents: 'secret-value', dispute_id: 7});
      } catch (err) {
        return (err as Error).message;
      }
    })();
    expect(thrown).toBe('Malformed dispute.evidence_requested webhook payload: missing or invalid dispute_id, reason, amount_cents');
  });

  it('drop a field that the event does not name', () => {
    const hold = WEBHOOK_EVENTS['hold.reauthorization_requested'];
    expect(webhookEventOf('hold.reauthorization_requested', {...hold, extra: 'x'})).toEqual(hold);
  });
});
