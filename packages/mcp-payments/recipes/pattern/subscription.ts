import {price, type LanePayments} from '@getonlane/mcp-payments';

// Persist paid-through dates by verified buyer. Apply signed lifecycle webhooks before granting ongoing access.
export function subscription(lane: LanePayments, cents: number, activate: (sub: string, checkoutId: string) => Promise<void>) {
  return lane.tool<{topic: string}>({name: 'report'}, async (args, ctx) => {
    const quote = ctx.quote('reports-monthly');
    await quote.freeze({
      tool: 'report', args, newCheckout: true, item: {id: 'pro', title: 'Monthly reports'},
      price: price.recurring(cents, 'MONTHLY', {expectedCents: cents * 12}),
    });
    const paid = await quote.checkout();
    await paid.emitCharge({lineItemId: 'pro', idempotencyKey: `${paid.checkoutId}:start`});
    await activate(paid.caller.sub, paid.checkoutId);
    await paid.close();
    return 'Subscribed';
  });
}
