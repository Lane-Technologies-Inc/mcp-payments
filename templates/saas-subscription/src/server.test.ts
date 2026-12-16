import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {envelopeOf, secretOf, signed} from '../../../packages/mcp-payments/fixtures/webhook.fixture.js';
import {createEntitlementStore} from './entitlements.js';
import {analyticsTools} from './analytics-tools.js';
import {exportReport, siteOverview} from './analytics.js';
import {PLAN, PLAN_CENTS, PLAN_PERIODS, readWebhookSecret, subscriptionTools, subscriptionWebhooks} from './tools.js';

const RESOURCE = new URL('https://pulseboard.example.com/mcp');
const SECRET = secretOf('subscription-template');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const NOBODY: Ctx = {caller: null};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;
const DAY_MS = 86_400_000;
const PRO = {plan: 'pro_monthly' as const};

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const store = createEntitlementStore();
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_pulseboard',
    clientSecret: 'mcps_test_pulseboard',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
    webhooks: {secret: SECRET, on: subscriptionWebhooks(store)},
  });
  const tools = subscriptionTools(lane, store, (ctx: Ctx) => ctx.caller);
  const analytics = analyticsTools(store, (ctx: Ctx) => ctx.caller);
  const subscribed = async (ctx: Ctx = ALICE) => {
    await tools.subscribe(PRO, ctx);
    await processor.approve([...processor.checkouts.values()].at(-1)!.checkoutId);
    return body(await tools.subscribe(PRO, ctx));
  };
  const deliver = (event: Record<string, unknown>, id = `msg_${String(event.event)}`) => lane.webhooks.handle(signed(envelopeOf(event), SECRET, {id}));
  return {processor, store, lane, tools, analytics, subscribed, deliver};
}

describe('the subscription template', () => {
  it('asks the buyer to approve one monthly line and a budget of twelve periods, and grants nothing before approval', async () => {
    const {tools, processor, store} = await setup();
    const handoff = body(await tools.subscribe(PRO, ALICE));
    expect(handoff).toMatchObject({status: 'payment_required', maximum_total_cents: PLAN_CENTS * PLAN_PERIODS});
    const line = processor.only().cart.line_items[0]!;
    expect([line.id, line.price.type, line.price.type === 'recurring' ? [line.price.amount_cents, line.price.frequency] : null]).toEqual([PLAN.id, 'recurring', [PLAN_CENTS, 'MONTHLY']]);
    expect(processor.only().subscriptions).toEqual([]);
    expect(store.get('user_alice')).toBeNull();
  });

  it('starts the subscription once after approval, closes the checkout, and answers the same plan on every retry', async () => {
    const {tools, processor, subscribed} = await setup();
    const started = await subscribed();
    const held = processor.only();
    expect(held.subscriptions.map((s) => [s.key, s.lineItemId, s.periodCents, s.status])).toEqual([[`${held.checkoutId}:${PLAN.id}:start`, PLAN.id, PLAN_CENTS, 'active']]);
    expect(started).toEqual({plan: PLAN.id, status: 'active', paid_through: held.subscriptions[0]!.paidThrough, access: true});
    expect(Date.parse(String(started.paid_through)) - Date.now()).toBeGreaterThan(29 * DAY_MS);
    expect(held.state).toBe('closed');
    expect(body(await tools.subscribe(PRO, ALICE))).toEqual(started);
    expect(processor.checkouts.size).toBe(1);
    expect(held.subscriptions).toHaveLength(1);
  });

  it('answers the status for free and opens no checkout', async () => {
    const {tools, processor, subscribed} = await setup();
    expect(body(await tools.subscription_status({}, ALICE))).toEqual({status: 'none', access: false});
    expect(processor.checkouts.size).toBe(0);
    const started = await subscribed();
    expect(body(await tools.subscription_status({}, ALICE))).toEqual(started);
  });

  it('cancels the subscription at Lane and keeps access until the end of the paid period', async () => {
    const {tools, processor, subscribed} = await setup();
    const started = await subscribed();
    const cancelled = body(await tools.cancel_subscription({}, ALICE));
    expect(cancelled).toEqual({plan: PLAN.id, status: 'cancelled', paid_through: started.paid_through, access: true});
    expect(processor.only().subscriptions[0]!.status).toBe('cancelled');
    expect(processor.subscriptionCancels).toEqual([{checkoutId: processor.only().checkoutId, lineItemId: PLAN.id, actor: 'user_alice'}]);
    expect(body(await tools.cancel_subscription({}, ALICE))).toEqual(cancelled);
    expect(processor.subscriptionCancels).toHaveLength(1);
  });

  it('starts a new checkout for a new subscription after a cancel', async () => {
    const {tools, processor, subscribed} = await setup();
    await subscribed();
    await tools.cancel_subscription({}, ALICE);
    expect(body(await tools.subscribe(PRO, ALICE))).toMatchObject({status: 'payment_required'});
    expect(processor.checkouts.size).toBe(2);
    expect(await subscribed()).toMatchObject({status: 'active', access: true});
  });

  it('pauses, resumes and ends the entitlement from subscription webhooks', async () => {
    const {processor, store, subscribed, deliver} = await setup();
    await subscribed();
    const checkoutId = processor.only().checkoutId;
    const base = {checkout_id: checkoutId, line_item_id: PLAN.id, payment_mandate_id: `pm_${checkoutId}`};
    const past = new Date(Date.now() - DAY_MS).toISOString();
    const later = new Date(Date.now() + 60 * DAY_MS).toISOString();

    expect((await deliver({event: 'subscription.paused', ...base, paid_through: past, paused_at: new Date(Date.now() + 1000).toISOString()})).status).toBe(200);
    expect(store.get('user_alice')).toMatchObject({status: 'paused', paidThrough: past});

    expect((await deliver({event: 'subscription.resumed', ...base, paid_through: later, resumed_at: new Date(Date.now() + 2000).toISOString()})).status).toBe(200);
    expect(store.get('user_alice')).toMatchObject({status: 'active', paidThrough: later});

    await deliver({event: 'subscription.paused', ...base, paid_through: past, paused_at: new Date(Date.now() + 1500).toISOString()}, 'msg_stale');
    expect(store.get('user_alice')).toMatchObject({status: 'active', paidThrough: later});

    await deliver({event: 'subscription.cancelled', ...base, cancelled_by: 'buyer', paid_through: past, cancelled_at: new Date(Date.now() + 3000).toISOString()});
    expect(store.get('user_alice')).toMatchObject({status: 'cancelled', paidThrough: past});

    await deliver({event: 'subscription.resumed', ...base, paid_through: later, resumed_at: new Date(Date.now() + 4000).toISOString()}, 'msg_after_cancel');
    expect(store.get('user_alice')).toMatchObject({status: 'cancelled', paidThrough: past});
  });

  it('ends access when a cancelled period is over, and ignores an unsigned delivery and an unknown checkout', async () => {
    const {tools, processor, store, lane, subscribed, deliver} = await setup();
    await subscribed();
    const checkoutId = processor.only().checkoutId;
    const past = new Date(Date.now() - DAY_MS).toISOString();
    const event = {event: 'subscription.cancelled', checkout_id: checkoutId, line_item_id: PLAN.id, payment_mandate_id: `pm_${checkoutId}`, cancelled_by: 'processor', paid_through: past, cancelled_at: new Date().toISOString()};

    expect((await lane.webhooks.handle(signed(envelopeOf(event), secretOf('another-secret')))).status).toBe(400);
    expect((await deliver({...event, checkout_id: 'chk_unknown'}, 'msg_unknown')).status).toBe(200);
    expect(store.get('user_alice')).toMatchObject({status: 'active'});

    await deliver(event);
    expect(body(await tools.subscription_status({}, ALICE))).toEqual({plan: PLAN.id, status: 'cancelled', paid_through: past, access: false});
  });

  it('keeps each subscription to its caller', async () => {
    const {tools, processor, subscribed} = await setup();
    await subscribed();
    expect(body(await tools.subscription_status({}, BOB))).toEqual({status: 'none', access: false});
    const stranger = await tools.cancel_subscription({}, BOB);
    expect(stranger.isError).toBe(true);
    expect(body(stranger)).toEqual({error: 'not_found'});
    for (const anonymous of [await tools.subscribe(PRO, NOBODY), await tools.subscription_status({}, NOBODY), await tools.cancel_subscription({}, NOBODY)]) {
      expect(anonymous.isError).toBe(true);
      expect(body(anonymous)).toEqual({error: 'unauthenticated'});
    }
    expect(processor.only().subscriptions[0]!.status).toBe('active');
  });

  it('answers the free site overview to anyone, and gates export_report behind an active plan', async () => {
    const {analytics, subscribed} = await setup();
    expect(body(await analytics.site_overview({site_id: 'demo-shop'}, ALICE))).toEqual(siteOverview('demo-shop'));
    const gated = await analytics.export_report({site_id: 'demo-shop', range_days: 7, format: 'csv'}, ALICE);
    expect(gated.isError).toBeUndefined();
    expect(body(gated)).toMatchObject({status: 'subscription_required', plan: 'pro_monthly', price_cents: PLAN_CENTS, next_step: expect.stringContaining('subscribe')});
    await subscribed();
    const report = body(await analytics.export_report({site_id: 'demo-shop', range_days: 7, format: 'csv'}, ALICE));
    expect(report).toEqual(exportReport('demo-shop', 7, 'csv'));
    expect(String(report.content).split('\n')[0]).toBe('date,visitors,pageviews,conversions,revenue_usd');
    expect(String(report.content).split('\n')).toHaveLength(8);
    expect(body(await analytics.export_report({site_id: 'demo-shop', range_days: 7, format: 'csv'}, BOB))).toMatchObject({status: 'subscription_required'});
    expect(body(await analytics.site_overview({site_id: 'nope'}, ALICE))).toMatchObject({error: 'unknown_site'});
  });

  it('starts without a webhook secret in sandbox, and requires one with a live key', () => {
    expect(readWebhookSecret({}, 'mcps_test_x')).toBeNull();
    expect(readWebhookSecret({LANE_WEBHOOK_SECRET: ' whsec_abc '}, 'mcps_test_x')).toBe('whsec_abc');
    expect(readWebhookSecret({LANE_WEBHOOK_SECRET: 'whsec_abc'}, 'mcps_live_x')).toBe('whsec_abc');
    expect(() => readWebhookSecret({}, 'mcps_live_x')).toThrow(/Missing LANE_WEBHOOK_SECRET/);
  });

  it('starts from readTemplateConfig, wires the webhook route, and resolves the caller through requestAuthenticator', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain('callerResolver(requestAuthenticator(config))');
    expect(server).toContain('server.use(demoSessions())');
    expect(server).toContain('readWebhookSecret(process.env, LANE_CLIENT_SECRET)');
    expect(server).not.toContain('console.');
    expect(server).toContain('resolveCaller: callerOf');
    expect(server).toContain('subscriptionTools(lane, store, callerOf)');
    expect(server).toContain('subscriptionWebhooks(store)');
    expect(server).toContain('lane.webhooks.handle');
    expect(server).not.toMatch(/localhost|console\./);
  });
});
