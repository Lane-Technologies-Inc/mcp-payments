import {price, type LanePayments} from '@getonlane/mcp-payments';

// Use a verified caller. Set variableBudget and a stable resolveCallId on the shared Lane client.
export function metered(lane: LanePayments, cents: number, build: (topic: string) => Promise<string>) {
  return lane.paidTool<{topic: string}>({
    name: 'report',
    price: price.metered(`${cents} cents per report`, {unit: 'report', unitPriceCents: cents}),
    unitsPerCall: 1,
  }, args => build(args.topic));
}
