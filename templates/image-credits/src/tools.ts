import {defineLineItem, type CallerIdentity, type LanePayments, type McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';
import type {CreditLedger} from './credits.js';
import {SIZES, renderImage, type Size} from './images.js';

export const PACKS = {
  starter: {credits: 100, priceCents: 500, item: defineLineItem({id: 'credits-100', title: '100 image credits', description: '100 credits for image generation: 10 square 1024px images.'})},
  studio: {credits: 500, priceCents: 2000, item: defineLineItem({id: 'credits-500', title: '500 image credits', description: '500 credits for image generation: 50 square 1024px images.'})},
} as const;

export const buyCredits = {
  name: 'buy_credits',
  description: 'Buy a pack of image credits: starter is 100 credits for $5.00, studio is 500 credits for $20.00. The first call answers payment_required; call again with the same arguments after the buyer approves.',
  schema: z.object({
    pack: z.enum(['starter', 'studio']).describe('The credit pack to buy.'),
    purchase_id: z.string().min(1).describe('A new id for each purchase. Send the same id only on the retry after approval.'),
  }),
};

export const generateImage = {
  name: 'generate_image',
  description: `Generate an image from a text prompt. Spends credits by size: ${Object.entries(SIZES)
    .map(([size, credits]) => `${size} costs ${credits}`)
    .join(', ')}. When the balance is short, it answers insufficient_credits and tells you to call buy_credits.`,
  schema: z.object({
    prompt: z.string().trim().min(3).max(1000).describe('What the image shows, for example "a lighthouse at dusk, watercolor".'),
    size: z.enum(Object.keys(SIZES) as [Size, ...Size[]]).default('1024x1024').describe('Width x height in pixels.'),
  }),
};

export const creditBalance = {
  name: 'credit_balance',
  description: 'Read your image credit balance and the credit price of each size. Free.',
  schema: z.object({}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

const UNAUTHENTICATED = text({error: 'caller_unauthenticated'}, true);

export function creditTools<Ctx>(lane: LanePayments<Ctx>, ledger: CreditLedger, callerOf: CallerOf<Ctx>) {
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
    generate_image: async (args: z.input<typeof generateImage.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return UNAUTHENTICATED;
      const size = args.size ?? '1024x1024';
      const cost = SIZES[size];
      if (!ledger.spend(caller.sub, cost)) {
        return text({
          status: 'insufficient_credits',
          balance: ledger.balance(caller.sub),
          cost,
          next_step: 'Call buy_credits with a pack and a new purchase_id, then call generate_image again.',
          packs: Object.entries(PACKS).map(([pack, p]) => ({pack, credits: p.credits, price_cents: p.priceCents})),
        });
      }
      return text({...renderImage(args.prompt, size), credits_spent: cost, balance: ledger.balance(caller.sub)});
    },
    credit_balance: async (_args: z.output<typeof creditBalance.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      return caller ? text({balance: ledger.balance(caller.sub), prices: SIZES}) : UNAUTHENTICATED;
    },
  };
}
