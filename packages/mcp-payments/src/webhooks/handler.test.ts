import {CheckoutService, DisputeService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {AttributionStatus, DisputeEvidenceStatus, ReversalStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {
  WEBHOOK_EVENT_TYPES,
  createLanePayments,
  createWebhookHandler,
  type DisputeEvidenceRequestedEvent,
  type MandateApprovedEvent,
  type SettlementFailedEvent,
  type WebhookDelivery,
  type WebhookEvent,
} from '../index.js';
import {instantToProto} from '../lib/proto.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';
import {EVENT_TIME, envelopeOf, secretOf, signed, WEBHOOK_EVENTS} from '../../fixtures/webhook.fixture.js';

const RESOURCE = new URL('https://shop.webhooks.example/mcp');
const SECRET = secretOf('handler-events');

const deliverEvent = (name: (typeof WEBHOOK_EVENT_TYPES)[number], secret = SECRET) =>
  signed(envelopeOf(WEBHOOK_EVENTS[name]), secret);

describe('event-driven WebhookHandler', () => {
  it('registers typed callbacks with .on(event, cb), .on(map), wildcard *, and removes them with .off()', async () => {
    const trace: string[] = [];
    const lane = createLanePayments({
      clientId: 'mcpc_wh', clientSecret: 'mcps_test_wh',
      resource: RESOURCE,
      webhooks: {secret: SECRET},
    });

    expect(Object.keys(lane.webhooks)).toEqual([]);
    expect(JSON.stringify(lane.webhooks)).not.toContain(SECRET.slice(6));

    const onApproved = (event: MandateApprovedEvent, delivery: WebhookDelivery) => {
      trace.push(`approved:${event.checkout_id}:${delivery.id}`);
    };
    const onAny = (event: WebhookEvent, delivery: WebhookDelivery) => {
      trace.push(`*:${event.event}:${delivery.timestamp}`);
    };

    const returned = lane.webhooks
      .on('mandate.approved', onApproved)
      .on('mandate.approved', onApproved)
      .on({
        'subscription.paused': (event) => {
          trace.push(`paused:${event.line_item_id}`);
        },
        'subscription.resumed': (event) => {
          trace.push(`resumed:${event.line_item_id}`);
        },
      })
      .on('*', onAny);
    expect(returned).toBe(lane.webhooks);

    expect(await lane.webhooks.handle(deliverEvent('mandate.approved'))).toEqual({status: 200});
    expect(await lane.webhooks.handle(deliverEvent('subscription.paused'))).toEqual({status: 200});

    lane.webhooks.off('mandate.approved', onApproved).off('*', onAny);
    expect(await lane.webhooks.handle(deliverEvent('mandate.approved'))).toEqual({status: 200});

    expect(trace).toEqual([
      'approved:chk_plan_demo:msg_2KWPBgLlAfxdpx2AI54pPJ85f4W',
      `*:mandate.approved:${EVENT_TIME}`,
      'paused:pro-plan',
      `*:subscription.paused:${EVENT_TIME}`,
    ]);
  });

  it('composes observer and responder callbacks and executes dispute and settlement RPC actions', async () => {
    const rpcCalls: string[] = [];
    const mock = laneMock((on) => {
      on.service(DisputeService, {
        submitDisputeEvidence: async (req) => {
          rpcCalls.push(`contest:${req.disputeId}:${req.idempotencyKey}`);
          return {
            outcome: {
              case: 'receipt',
              value: {
                disputeId: req.disputeId,
                status: DisputeEvidenceStatus.SUBMITTED,
                attributionStatus: AttributionStatus.VERIFIED,
              },
            },
          };
        },
        acceptDispute: async (req) => {
          rpcCalls.push(`accept:${req.disputeId}:${req.reason}`);
          return {
            outcome: {
              case: 'receipt',
              value: {
                disputeId: req.disputeId,
                status: DisputeEvidenceStatus.ACCEPTED,
                attributionStatus: AttributionStatus.UNVERIFIED,
              },
            },
          };
        },
      });
      on.service(CheckoutService, {
        reverseCheckout: async (req) => {
          rpcCalls.push(`reverse:${req.checkoutId}:${req.idempotencyKey}:${req.reason}`);
          return {
            outcome: {
              case: 'reversed',
              value: {
                reversalId: 'rev_1',
                checkoutId: req.checkoutId,
                orderId: 'ord_1',
                status: ReversalStatus.REFUNDED,
                reversedAmountCents: 1500n,
                reason: req.reason,
                reversedAt: instantToProto(EVENT_TIME, 'reversed_at'),
                duplicate: false,
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments({
      clientId: 'mcpc_wh', clientSecret: 'mcps_test_wh',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      webhooks: {secret: SECRET},
    });

    const observed: string[] = [];
    lane.webhooks
      .on('dispute.evidence_requested', (event: DisputeEvidenceRequestedEvent) => {
        observed.push(`saw:${event.dispute_id}`);
      })
      .on('dispute.evidence_requested', (event) => ({
        evidence: {delivered: event.checkout_id},
        summary: 'Delivered full report.',
      }))
      .on('settlement.failed', (event: SettlementFailedEvent) => ({
        reverse: true,
        reason: event.failure_code,
      }));

    const disputeAnswer = await lane.webhooks.handle(deliverEvent('dispute.evidence_requested'));
    expect(disputeAnswer).toEqual({
      status: 200,
      receipt: {
        disputeId: 'dsp_3f9a1c7e2b40',
        status: 'submitted',
        attributionStatus: 'verified',
      },
    });

    const settlementAnswer = await lane.webhooks.handle(deliverEvent('settlement.failed'));
    expect(settlementAnswer).toEqual({
      status: 200,
      reversal: {
        reversalId: 'rev_1',
        checkoutId: 'chk_plan_demo',
        orderId: 'ord_1',
        status: 'refunded',
        reversedAmountCents: 1500,
        reason: 'CAPTURE_FAILED',
        reversedAt: EVENT_TIME,
        duplicate: false,
      },
    });

    expect(observed).toEqual(['saw:dsp_3f9a1c7e2b40']);
    expect(rpcCalls).toEqual([
      'contest:dsp_3f9a1c7e2b40:dispute.evidence_requested:dsp_3f9a1c7e2b40',
      'reverse:chk_plan_demo:settlement.failed:chk_plan_demo:CAPTURE_FAILED',
    ]);

    const perCall = createLanePayments({
      clientId: 'mcpc_wh', clientSecret: 'mcps_test_wh',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      webhooks: {secret: SECRET},
    });
    const accepted = await perCall.webhooks.handle(deliverEvent('dispute.evidence_requested'), {
      'dispute.evidence_requested': () => ({accept: true, reason: 'goodwill'}),
    });
    expect(accepted).toMatchObject({status: 200, receipt: {status: 'accepted'}});
  });

  it('fails closed with 500 when two callbacks return answers for the same action event', async () => {
    const lane = createLanePayments({
      clientId: 'mcpc_wh', clientSecret: 'mcps_test_wh',
      resource: RESOURCE,
      webhooks: {secret: SECRET},
    });
    lane.webhooks
      .on('dispute.evidence_requested', () => ({accept: true}))
      .on('dispute.evidence_requested', () => ({accept: true, reason: 'duplicate'}));

    const res = await lane.webhooks.handle(deliverEvent('dispute.evidence_requested'));
    expect(res).toEqual({
      status: 500,
      error: 'Internal webhook handler error',
    });
  });

  it('supports standalone createWebhookHandler with .on(), .off(), and per-call callbacks', async () => {
    const seen: string[] = [];
    const handler = createWebhookHandler({
      secret: SECRET,
    }).on('mandate.cancelled', (event) => {
      seen.push(`cancelled:${event.cancelled_by}`);
    });

    expect(await handler.handle(deliverEvent('mandate.cancelled'))).toEqual({status: 200});
    expect(
      await handler.handle(deliverEvent('mandate.declined'), {
        'mandate.declined': (event) => {
          seen.push(`declined:${event.checkout_id}`);
        },
      }),
    ).toEqual({status: 200});

    expect(seen).toEqual([
      'cancelled:buyer',
      'declined:chk_plan_demo',
    ]);
    expect('onOtlpLogs' in handler).toBe(false);
    expect('offOtlpLogs' in handler).toBe(false);
    expect('handleOtlpLogs' in handler).toBe(false);
  });

  it('rejects unknown or console-only telemetry event keys and non-function callbacks with TypeError', async () => {
    const handler = createWebhookHandler({secret: SECRET});
    expect(() => handler.on('unknown.event' as never, () => undefined)).toThrow(TypeError);
    expect(() => handler.on('telemetry.events' as never, () => undefined)).toThrow(TypeError);
    expect(() => handler.on('telemetry.otlp_logs' as never, () => undefined)).toThrow(TypeError);
    expect(() => handler.on('mandate.approved', 'not-a-fn' as never)).toThrow(TypeError);
    expect(() => handler.off('unknown.event' as never, () => undefined)).toThrow(TypeError);
    await expect(
      handler.handle(deliverEvent('mandate.approved'), {'bogus.event': () => undefined} as never),
    ).rejects.toThrow(TypeError);
  });

  it('returns a generic 500 error without leaking internal callback exception details', async () => {
    const handler = createWebhookHandler({secret: SECRET}).on('mandate.approved', () => {
      throw new Error('postgres://admin:s3cret@db.internal:5432/prod relation missing');
    });
    const res = await handler.handle(deliverEvent('mandate.approved'));
    expect(res).toEqual({status: 500, error: 'Internal webhook handler error'});
    expect(JSON.stringify(res)).not.toContain('postgres');
    expect(JSON.stringify(res)).not.toContain('s3cret');
  });
});
