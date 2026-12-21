import type {LanePayments} from '@getonlane/mcp-payments';

// Enforce uniqueness on checkoutId in the durable ledger. Spend credits atomically per verified buyer.
export function credits(lane: LanePayments, cents: number, grantOnce: (sub: string, checkoutId: string) => Promise<number>) {
  return lane.paidTool<{topic: string}>({
    name: 'report', item: {id: 'pack', title: 'Report credit pack'}, price: cents,
  }, async (_, paid) => ({balance: await grantOnce(paid.caller.sub, paid.checkoutId)}));
}
