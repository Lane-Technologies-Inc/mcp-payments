import type {LanePayments} from '@getonlane/mcp-payments';

// Reuse the listed name, description, JSON inputSchema and annotations. Use the agreed integer cents.
export function fixed(lane: LanePayments, cents: number, build: (topic: string) => Promise<string>) {
  return lane.paidTool<{topic: string}>({name: 'report', price: cents}, args => build(args.topic));
}
