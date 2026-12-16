import {defineLineItem, price, type CallerIdentity, type LanePayments, type McpToolResult, type WebhookHandlers} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {hasAccess, type Entitlement, type EntitlementStore} from './entitlements.js';

export const PLAN = defineLineItem({
  id: 'pro-monthly',
  title: 'Pulseboard Pro',
  description: 'Report exports and the other Pro tools of Pulseboard Analytics, billed each month until you cancel.',
});
export const PLAN_KEY = 'pro_monthly';
export const PLAN_CENTS = 1500;
export const PLAN_PERIODS = 12;

const PLAN_PRICE = price.recurring(PLAN_CENTS, 'MONTHLY', {expectedCents: PLAN_CENTS * PLAN_PERIODS});
const QUOTE_ID = `subscription:${PLAN.id}`;

export const subscribe = {
  name: 'subscribe',
  description:
    'Subscribe to Pulseboard Pro: report exports and every Pro tool for $15.00 each month until cancelled. The buyer approves up to 12 months. The first call answers payment_required; call again after approval to start the plan.',
  schema: z.object({plan: z.literal(PLAN_KEY).describe('The plan to subscribe to.')}),
};

export const subscriptionStatus = {
  name: 'subscription_status',
  description: 'Read the plan of the caller, its status, the end of the paid period and whether the caller has access. Free.',
  schema: z.object({}),
};

export const cancelSubscription = {
  name: 'cancel_subscription',
  description: 'Cancel the subscription. Lane bills no later period, and access continues until the end of the paid period.',
  schema: z.object({}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

const view = (e: Entitlement | null) =>
  e ? {plan: e.plan, status: e.status, paid_through: e.paidThrough, access: hasAccess(e)} : {status: 'none', access: false};

const UNAUTHENTICATED = text({error: 'unauthenticated'}, true);

export function subscriptionTools<Ctx>(lane: LanePayments<Ctx>, store: EntitlementStore, callerOf: CallerOf<Ctx>) {
  const start = lane.tool<z.output<typeof subscribe.schema>>(
    {name: subscribe.name, description: subscribe.description, inputSchema: z.toJSONSchema(subscribe.schema) as Record<string, unknown>},
    async (args, ctx) => {
      const quote = ctx.quote(QUOTE_ID);
      await quote.freeze({item: PLAN, price: PLAN_PRICE, tool: subscribe.name, args, newCheckout: true});
      const paid = await quote.checkout();
      const started = await paid.emitCharge({lineItemId: PLAN.id, idempotencyKey: `${paid.checkoutId}:${PLAN.id}:start`});
      const entitlement = store.start({sub: paid.caller.sub, checkoutId: paid.checkoutId, plan: PLAN.id, paidThrough: started.subscription?.paid_through ?? null});
      const closed = await paid.close();
      if (!closed.ok) return closed.response;
      return view(entitlement);
    },
  );
  return {
    subscribe: async (args: z.output<typeof subscribe.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return UNAUTHENTICATED;
      const known = store.get(caller.sub);
      if (known && known.status !== 'cancelled') return text(view(known));
      return start(args, ctx);
    },
    subscription_status: async (_args: z.output<typeof subscriptionStatus.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      return caller ? text(view(store.get(caller.sub))) : UNAUTHENTICATED;
    },
    cancel_subscription: async (_args: z.output<typeof cancelSubscription.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return UNAUTHENTICATED;
      const known = store.get(caller.sub);
      if (!known) return text({error: 'not_found'}, true);
      if (known.status === 'cancelled') return text(view(known));
      const cancelled = await lane.fromContext(ctx).cancelSubscription({checkoutId: known.checkoutId, lineItemId: PLAN.id});
      if (!cancelled.ok) return cancelled.response;
      return text(view(store.apply(known.checkoutId, {status: 'cancelled', paidThrough: known.paidThrough, at: new Date().toISOString()})));
    },
  };
}

export function readWebhookSecret(env: Readonly<Record<string, string | undefined>>, clientSecret: string): string | null {
  const secret = env.LANE_WEBHOOK_SECRET?.trim();
  if (secret) return secret;
  if (clientSecret.startsWith('mcps_test_')) return null;
  throw new Error(
    'Missing LANE_WEBHOOK_SECRET. A live server needs subscription webhooks: add a webhook endpoint for /webhooks/lane in the Lane Console under Settings, and set LANE_WEBHOOK_SECRET to its whsec_ secret.',
  );
}

export function subscriptionWebhooks(store: EntitlementStore): WebhookHandlers {
  return {
    'subscription.paused': (e) => {
      store.apply(e.checkout_id, {status: 'paused', paidThrough: e.paid_through, at: e.paused_at});
    },
    'subscription.resumed': (e) => {
      store.apply(e.checkout_id, {status: 'active', paidThrough: e.paid_through, at: e.resumed_at});
    },
    'subscription.cancelled': (e) => {
      store.apply(e.checkout_id, {status: 'cancelled', paidThrough: e.paid_through, at: e.cancelled_at});
    },
  };
}
