import type {CallerIdentity, McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {SITES, exportReport, siteOverview, type SiteId} from './analytics.js';
import {hasAccess, type EntitlementStore} from './entitlements.js';
import {PLAN_CENTS, PLAN_KEY} from './tools.js';

const SITE_ID = z.enum(Object.keys(SITES) as [SiteId, ...SiteId[]]).describe('The tracked site.');

export const siteOverviewTool = {
  name: 'site_overview',
  description: 'Read the visitors and pageviews of a tracked site for the last 7 days. Free on every plan.',
  schema: z.object({site_id: SITE_ID}),
};

export const exportReportTool = {
  name: 'export_report',
  description: 'Export daily visitors, pageviews, conversions and revenue of a site as CSV or JSON. Pro plan only: without it, the answer tells you to call subscribe.',
  schema: z.object({
    site_id: SITE_ID,
    range_days: z.number().int().min(1).max(90).default(30).describe('How many days back to export, ending on the last full day.'),
    format: z.enum(['csv', 'json']).default('csv'),
  }),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

export function analyticsTools<Ctx>(store: EntitlementStore, callerOf: CallerOf<Ctx>) {
  return {
    site_overview: async (args: {site_id: string}, _ctx: Ctx): Promise<McpToolResult> => text(siteOverview(args.site_id)),
    export_report: async (args: z.input<typeof exportReportTool.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return text({error: 'unauthenticated'}, true);
      const entitlement = store.get(caller.sub);
      if (!entitlement || !hasAccess(entitlement)) {
        return text({
          status: 'subscription_required',
          plan: PLAN_KEY,
          price_cents: PLAN_CENTS,
          next_step: `Call subscribe with plan "${PLAN_KEY}" ($15.00 each month), then call export_report again.`,
        });
      }
      return text(exportReport(args.site_id, args.range_days ?? 30, args.format ?? 'csv'));
    },
  };
}
