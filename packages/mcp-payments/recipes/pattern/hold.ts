import {computeProofHash, type LanePayments} from '@getonlane/mcp-payments';

// Enqueue once per checkoutId. Cancel a failed job. Retry settlement independently of delivery.
export function hold(lane: LanePayments, cents: number, enqueue: (checkoutId: string, topic: string) => Promise<string>) {
  return lane.tool<{topic: string}>({name: 'report'}, async (args, ctx) => {
    const quote = ctx.quote(`report:${args.topic}`);
    await quote.freeze({tool: 'report', args, item: {id: 'report', title: 'Report'}, price: cents, newCheckout: true});
    const paid = await quote.checkout();
    return enqueue(paid.checkoutId, args.topic);
  });
}

export async function capture(lane: LanePayments, checkoutId: string, report: string) {
  const merchant = lane.asMerchant();
  await merchant.emitCharge({checkoutId, lineItemId: 'report', idempotencyKey: `${checkoutId}:report`});
  return merchant.close({checkoutId, orderId: checkoutId, proofHash: await computeProofHash(report)});
}
