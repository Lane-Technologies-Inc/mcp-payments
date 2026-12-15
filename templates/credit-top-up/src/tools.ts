import {defineLineItem, type CallerIdentity, type LanePayments, type McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';
import type {CreditLedger} from './credits.js';

export const PACKS = {
  starter: {credits: 100, priceCents: 500, item: defineLineItem({id: 'credits-100', title: '100 credits', description: '100 credits for credit-gated tools.'})},
  pro: {credits: 1000, priceCents: 4000, item: defineLineItem({id: 'credits-1000', title: '1,000 credits', description: '1,000 credits for credit-gated tools.'})},
} as const;
export const EXTRACT_COST_CREDITS = 5;

export type ExtractPage = (url: string) => Promise<Record<string, string>>;

export const buyCredits = {
  name: 'buy_credits',
  description: 'Buy a pack of credits: starter is 100 credits for $5.00, pro is 1,000 credits for $40.00.',
  schema: z.object({
    pack: z.enum(['starter', 'pro']),
    purchase_id: z.string().min(1).describe('A new id for each purchase. Send the same id only on the retry after approval.'),
  }),
};

export const extractWebsite = {
  name: 'extract_website',
  description: `Extract structured fields from a web page for ${EXTRACT_COST_CREDITS} credits. When the balance is short, it tells you to call buy_credits.`,
  schema: z.object({url: z.url()}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

export function creditTools<Ctx>(lane: LanePayments<Ctx>, ledger: CreditLedger, extractPage: ExtractPage, callerOf: CallerOf<Ctx>) {
  return {
    buy_credits: lane.paidTool<z.output<typeof buyCredits.schema>>(
      {
        name: buyCredits.name,
        description: buyCredits.description,
        inputSchema: z.toJSONSchema(buyCredits.schema) as Record<string, unknown>,
        item: (args) => PACKS[args.pack].item,
        price: (args) => PACKS[args.pack].priceCents,
      },
      (args, paid) => ({
        pack: args.pack,
        credits_added: PACKS[args.pack].credits,
        balance: ledger.grant(paid.caller.sub, PACKS[args.pack].credits, paid.checkoutId),
      }),
    ),
    extract_website: async (args: z.output<typeof extractWebsite.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return text({error: 'caller_unauthenticated'}, true);
      if (!ledger.spend(caller.sub, EXTRACT_COST_CREDITS)) {
        return text({
          status: 'insufficient_credits',
          balance: ledger.balance(caller.sub),
          cost: EXTRACT_COST_CREDITS,
          next_step: 'Call buy_credits with a pack and a new purchase_id, then call extract_website again.',
          packs: Object.entries(PACKS).map(([pack, p]) => ({pack, credits: p.credits, price_cents: p.priceCents})),
        });
      }
      const fields = await extractPage(args.url);
      return text({url: args.url, fields, credits_spent: EXTRACT_COST_CREDITS, balance: ledger.balance(caller.sub)});
    },
  };
}
