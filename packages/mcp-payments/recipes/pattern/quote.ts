import type {LanePayments} from '@getonlane/mcp-payments';

// Reuse the immutable server quote and agreed cents on retry. autoClose captures on success.
export function quote(lane: LanePayments, lookup: (topic: string) => {id: string; cents: number}, build: (topic: string) => Promise<string>) {
  return lane.tool<{topic: string}>({name: 'report'}, async (args, ctx) => {
    const offer = lookup(args.topic);
    const quote = ctx.quote(offer.id);
    await quote.freeze({tool: 'report', args, item: {id: 'report', title: 'Report'}, price: offer.cents});
    await quote.checkout({autoClose: true});
    return build(args.topic);
  });
}
