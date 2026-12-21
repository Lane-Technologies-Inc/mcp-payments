import type {LanePayments} from '@getonlane/mcp-payments';

// Use a verified caller and server-side catalog. Check availability and totals before freezing.
export function cart(lane: LanePayments, cents: number, deliverOnce: (checkoutId: string) => Promise<string>) {
  const add = lane.tool<{topic: string; requestId: string}>({name: 'add_report'}, async (args, ctx) => {
    await ctx.quote(args.topic).add({item: {id: 'report', title: 'Report'}, price: cents, idempotencyKey: args.requestId});
    return 'Added';
  });
  const checkout = lane.tool<{topic: string}>({name: 'report'}, async (args, ctx) => {
    const quote = ctx.quote(args.topic);
    await quote.freeze({tool: 'report', args});
    const paid = await quote.checkout({autoClose: true});
    return deliverOnce(paid.checkoutId);
  });
  return {add, checkout};
}
