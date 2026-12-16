import {describe, expect, it} from 'vitest';
import {createLanePayments, type CallerIdentity, type McpToolResult} from '../index.js';
import {templateProcessor} from '../../fixtures/template-processor.fixture.js';

const RESOURCE = new URL('https://courts.unit.example/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'usr_courts'}};
const body = (r: McpToolResult) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;
const ARGS = {quote_id: 'q_1', slot: '18:00'};

async function shop() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_courts',
    clientSecret: 'mcps_test_courts',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  return {processor, lane};
}

describe('a quote that one tool adds, freezes and checks out', () => {
  it('refuses the add of the paid retry with quote_frozen and names freeze({ lineItems })', async () => {
    const {processor, lane} = await shop();
    const bookCourt = lane.tool<{quote_id: string; slot: string}>({name: 'book_court'}, async (args, ctx) => {
      const quote = ctx.quote(args.quote_id);
      await quote.add({id: 'court', title: `Court at ${args.slot}`, price: 1200});
      await quote.freeze({tool: 'book_court', args});
      const paid = await quote.checkout();
      await paid.emitCharge({lineItemId: 'court', idempotencyKey: `${paid.checkoutId}:court`});
      return paid.withReceipt({content: [{type: 'text', text: 'Court booked.'}]});
    });

    expect(body(await bookCourt(ARGS, ALICE))).toMatchObject({status: 'payment_required', checkout_id: processor.only().checkoutId});
    await processor.approve(processor.only().checkoutId);

    const retry = await bookCourt(ARGS, ALICE).catch((err: unknown) => err as Error & {code?: string});
    expect(retry).toBeInstanceOf(Error);
    expect((retry as Error & {code?: string}).code).toBe('quote_frozen');
    expect((retry as Error).message).toContain('freeze({ tool, args, lineItems })');
    expect(processor.only().charges).toEqual([]);
    expect(processor.closes).toEqual([]);
  });

  it('answers the paid result on the retry when the tool freezes its lines in one call, bills once, and refuses a repeat after the close', async () => {
    const {processor, lane} = await shop();
    const bookCourt = lane.tool<{quote_id: string; slot: string}>({name: 'book_court'}, async (args, ctx) => {
      const quote = ctx.quote(args.quote_id);
      await quote.freeze({
        tool: 'book_court',
        args,
        lineItems: [{id: 'court', title: `Court at ${args.slot}`, price: 1200}],
      });
      await quote.checkout({autoClose: true});
      return 'Court booked.';
    });

    expect(body(await bookCourt(ARGS, ALICE))).toMatchObject({status: 'payment_required', maximum_total_cents: 1200});
    expect(body(await bookCourt(ARGS, ALICE))).toMatchObject({status: 'payment_required', checkout_id: processor.only().checkoutId});
    await processor.approve(processor.only().checkoutId);

    expect((await bookCourt(ARGS, ALICE)).content).toEqual([{type: 'text', text: 'Court booked.'}]);
    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents])).toEqual([['court', 1200]]);
    expect(processor.closes.map((c) => c.checkoutId)).toEqual([held.checkoutId]);

    const repeat = await bookCourt(ARGS, ALICE);
    expect(repeat.isError).toBe(true);
    expect(body(repeat)).toMatchObject({error: 'checkout_closed'});
    expect(processor.checkouts.size).toBe(1);
    expect(held.charges).toHaveLength(1);
  });
});
