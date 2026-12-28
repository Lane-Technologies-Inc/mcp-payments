import {PaymentNotAdmitted, computeProofHash, defineLineItem, price, type CallerIdentity, type LanePayments, type McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';
import type {Design, DesignBook} from './designs.js';
import {DELIVERABLES, REVISIONS, STYLES, quoteLogo, renderConcepts, type Deliverable, type Style} from './studio.js';

export const LOGO_DESIGN = defineLineItem({
  id: 'logo-design',
  title: 'Logo and brand design',
  description: 'Logo concepts and brand assets for one business, billed on accepted delivery, up to the quote.',
});

const brief = {
  business_name: z.string().trim().min(1).max(60).describe('The business name exactly as it appears in the logo.'),
  style: z.enum(Object.keys(STYLES) as [Style, ...Style[]]).describe('The visual direction of the brand.'),
  deliverables: z
    .array(z.enum(Object.keys(DELIVERABLES) as [Deliverable, ...Deliverable[]]))
    .min(1)
    .refine((d) => d.includes('logo'), 'deliverables must include logo')
    .describe('What to design: logo (three concepts, required), palette, favicon, social_banner.'),
};

const DESIGN_ID = z.string().min(1).describe('Your id for this design. Send the same id on the retry after approval and to every later tool of the design.');

export const quoteLogoTool = {
  name: 'quote_logo',
  description: `Quote a logo and brand design from a brief. Free. Answers quote_cents, the most the design can cost including ${REVISIONS} revision rounds, and the acceptance criteria that the delivery must pass.`,
  schema: z.object(brief),
};

export const startDesign = {
  name: 'start_design',
  description: 'Start a design from a brief. The buyer approves up to the quote; Lane bills the final amount only when the buyer accepts the delivery. The first call answers payment_required; call again with the same arguments after approval.',
  schema: z.object({design_id: DESIGN_ID, ...brief}),
};

export const deliverConcepts = {
  name: 'deliver_concepts',
  description: `Get the next delivery of a started design: three SVG logo concepts and the other deliverables, with the result of each acceptance check. A call after a failed check is a revision round (${REVISIONS} included).`,
  schema: z.object({design_id: DESIGN_ID}),
};

export const acceptDelivery = {
  name: 'accept_delivery',
  description: 'Accept the latest delivery of a design. Bills the final amount when every acceptance check passes; otherwise answers revise with the failed criteria.',
  schema: z.object({design_id: DESIGN_ID}),
};

export const cancelDesign = {
  name: 'cancel_design',
  description: 'Cancel a design that is not accepted. Lane releases the hold on the buyer funds.',
  schema: z.object({design_id: DESIGN_ID}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

const failedOf = (design: Design) => (design.status === 'delivered' ? design.criteria.filter((c) => design.delivery.checks[c] !== true) : []);
const revisionsLeft = (design: Design) => (design.status === 'delivered' || design.status === 'accepted' ? 1 + REVISIONS - design.delivery.round : REVISIONS);

const view = (design: Design) => ({
  design_id: design.designId,
  status: design.status,
  quote_cents: design.quoteCents,
  criteria: design.criteria,
  ...(design.status === 'accepted' ? {amount_cents: design.delivery.amountCents} : {}),
});

const quoteIdOf = (designId: string) => `design:${designId}`;
const NOT_FOUND = (designId: string) => text({error: 'not_found', design_id: designId}, true);

export function designTools<Ctx>(lane: LanePayments<Ctx>, book: DesignBook, callerOf: CallerOf<Ctx>) {
  return {
    quote_logo: async (args: z.output<typeof quoteLogoTool.schema>): Promise<McpToolResult> => {
      const {quoteCents, criteria} = quoteLogo(args);
      return text({quote_cents: quoteCents, criteria, revisions_included: REVISIONS, turnaround: 'immediate'});
    },
    start_design: lane.tool<z.output<typeof startDesign.schema>>(
      {name: startDesign.name, description: startDesign.description, inputSchema: z.toJSONSchema(startDesign.schema) as Record<string, unknown>},
      async (args, ctx) => {
        const {quoteCents, criteria} = quoteLogo(args);
        const quote = ctx.quote(quoteIdOf(args.design_id));
        await quote.freeze({
          item: LOGO_DESIGN,
          price: price.variable(`Up to $${(quoteCents / 100).toFixed(2)}, billed on accepted delivery`, {maxCentsPerCharge: quoteCents}),
          maximumTotalCents: quoteCents,
          tool: startDesign.name,
          args,
        });
        const paid = await quote.checkout();
        const {business_name, style, deliverables} = args;
        return view(book.open({designId: args.design_id, sub: paid.caller.sub, checkoutId: paid.checkoutId, brief: {business_name, style, deliverables}, quoteCents, criteria}));
      },
    ),
    deliver_concepts: async (args: z.output<typeof deliverConcepts.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      const design = caller ? book.get(caller.sub, args.design_id) : null;
      if (!caller || !design) return NOT_FOUND(args.design_id);
      if (design.status === 'accepted' || design.status === 'cancelled') return text(view(design));
      if (design.status === 'delivered' && failedOf(design).length === 0) return text({...view(design), round: design.delivery.round, ...design.delivery.artifact, failed: []});
      const round = design.status === 'delivered' ? design.delivery.round + 1 : 1;
      if (round > 1 + REVISIONS) return text({error: 'no_revisions_left', design_id: design.designId}, true);
      const rendered = renderConcepts(design.brief, round);
      const delivered = book.deliver(caller.sub, design.designId, {round, artifact: rendered.package, amountCents: rendered.amountCents, checks: rendered.checks});
      return text({...view(delivered), round, ...rendered.package, failed: failedOf(delivered), revisions_left: revisionsLeft(delivered)});
    },
    accept_delivery: async (args: z.output<typeof acceptDelivery.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      const design = caller ? book.get(caller.sub, args.design_id) : null;
      if (!caller || !design) return NOT_FOUND(args.design_id);
      if (design.status !== 'delivered') return text(view(design));
      const failed = failedOf(design);
      if (failed.length > 0) return text({design_id: design.designId, status: 'revise', failed, revisions_left: revisionsLeft(design)});
      const quote = lane.fromContext(ctx).quote(quoteIdOf(design.designId));
      try {
        await quote.emitCharge({lineItemId: LOGO_DESIGN.id, amountCents: design.delivery.amountCents, idempotencyKey: `${design.checkoutId}:${LOGO_DESIGN.id}:final`});
      } catch (err) {
        if (err instanceof PaymentNotAdmitted) return err.result;
        throw err;
      }
      const closed = await quote.close({proofHash: await computeProofHash(design.delivery.artifact)});
      if (!closed.ok) return closed.response;
      return text(view(book.accept(caller.sub, design.designId)));
    },
    cancel_design: async (args: z.output<typeof cancelDesign.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return NOT_FOUND(args.design_id);
      const cancelled = await lane.fromContext(ctx).quote(quoteIdOf(args.design_id)).cancel({reason: 'cancelled_by_buyer'});
      if (!cancelled.ok) return cancelled.response;
      book.cancel(caller.sub, args.design_id);
      return cancelled.result;
    },
  };
}
