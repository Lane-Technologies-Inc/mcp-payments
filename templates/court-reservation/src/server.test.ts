import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {COURTS, RENTALS, createClub, type Club} from './club.js';
import {bookingTools} from './tools.js';

const RESOURCE = new URL('https://courts.example.com/mcp');
const NOW = new Date('2026-12-15T09:00:00.000Z');
const DATE = '2026-12-19';
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const courtsOf = (day: ReturnType<Club['availability']>) => (day.courts ?? []);
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_courts',
    clientSecret: 'mcps_test_courts',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  const club = createClub(() => NOW);
  const tools = bookingTools(lane, club);
  const free = (court = 'court-1') => {
    const slot = courtsOf(club.availability(DATE)).find((c) => c.court_id === court)!.slots.find((s) => s.available && s.start_hour >= 17)!;
    return slot.start_hour;
  };
  const cart = async (ctx: Ctx = ALICE, booking_id = 'b1') => {
    const start_hour = free();
    await tools.add_court({booking_id, request_id: 'r1', court_id: 'court-1', date: DATE, start_hour, hours: 1}, ctx);
    await tools.add_rental({booking_id, request_id: 'r2', item: 'racket', quantity: 2}, ctx);
    return start_hour;
  };
  return {processor, club, tools, free, cart};
}

describe('the court-reservation template', () => {
  it('answers the open slots and prices of every court for free, from built-in data', async () => {
    const {processor, tools, club} = await setup();
    const day = body(await tools.check_availability({date: DATE}, ALICE));
    expect(day).toEqual(club.availability(DATE));
    const courts = day.courts as {court_id: string; slots: {start_hour: number; price_cents: number; available: boolean}[]}[];
    expect(courts.map((c) => c.court_id)).toEqual(Object.keys(COURTS));
    const slots = courts[0]!.slots;
    expect(slots.map((s) => s.start_hour)).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    expect(slots.find((s) => s.start_hour === 9)!.price_cents).toBe(COURTS['court-1'].hourlyCents);
    expect(slots.find((s) => s.start_hour === 18)!.price_cents).toBe(Math.round(COURTS['court-1'].hourlyCents * 1.25));
    expect(slots.some((s) => !s.available)).toBe(true);
    expect(body(await tools.check_availability({date: DATE}, ALICE))).toEqual(day);
    expect(processor.checkouts.size).toBe(0);
  });

  it('refuses a date in the past or more than 30 days ahead', async () => {
    const {tools} = await setup();
    expect(body(await tools.check_availability({date: '2026-12-14'}, ALICE))).toMatchObject({error: 'date_out_of_range'});
    expect(body(await tools.check_availability({date: '2027-01-30'}, ALICE))).toMatchObject({error: 'date_out_of_range'});
  });

  it('adds a court and rentals to one quote, and a retried add with the same request_id adds once', async () => {
    const {tools, free} = await setup();
    const start_hour = free();
    const court = {booking_id: 'b1', request_id: 'r1', court_id: 'court-1' as const, date: DATE, start_hour, hours: 2};
    const first = body(await tools.add_court(court, ALICE));
    expect(body(await tools.add_court(court, ALICE))).toEqual(first);
    const rental = {booking_id: 'b1', request_id: 'r2', item: 'balls' as const, quantity: 1};
    await tools.add_rental(rental, ALICE);
    const view = body(await tools.add_rental(rental, ALICE));
    const lines = view.lines as {id: string; quantity: number; price_cents: number}[];
    expect(lines.map((l) => [l.id, l.quantity])).toEqual([
      [`court:court-1:${DATE}:${start_hour}:2`, 1],
      ['rental:balls', 1],
    ]);
    expect(view.total_cents).toBe(lines.reduce((sum, l) => sum + l.price_cents, 0));
  });

  it('refuses a court slot that is taken, closed or overlaps one in the cart', async () => {
    const {tools, club, free} = await setup();
    const taken = courtsOf(club.availability(DATE))[0]!.slots.find((s) => !s.available)!.start_hour;
    const refusal = body(await tools.add_court({booking_id: 'b1', request_id: 'r1', court_id: 'court-1', date: DATE, start_hour: taken, hours: 1}, ALICE));
    expect(refusal).toMatchObject({error: 'slot_unavailable'});
    expect(body(await tools.add_court({booking_id: 'b1', request_id: 'r2', court_id: 'court-1', date: DATE, start_hour: 21, hours: 2}, ALICE))).toMatchObject({error: 'slot_unavailable'});
    const start_hour = free();
    const added = body(await tools.add_court({booking_id: 'b1', request_id: 'r3', court_id: 'court-1', date: DATE, start_hour, hours: 1}, ALICE));
    expect(body(await tools.add_court({booking_id: 'b1', request_id: 'r4', court_id: 'court-1', date: DATE, start_hour, hours: 1}, ALICE))).toEqual(added);
    expect(body(await tools.add_court({booking_id: 'b1', request_id: 'r5', court_id: 'court-1', date: DATE, start_hour, hours: 2}, ALICE))).toMatchObject({error: 'already_in_cart'});
  });

  it('removes an item from the cart', async () => {
    const {tools, cart} = await setup();
    await cart();
    const view = body(await tools.remove_item({booking_id: 'b1', line_item_id: 'rental:racket'}, ALICE));
    expect((view.lines as {id: string}[]).map((l) => l.id)).toEqual([expect.stringMatching(/^court:court-1:/)]);
  });

  it('freezes the cart at checkout, asks for one approval of its total, then books and bills each line', async () => {
    const {processor, tools, club, cart} = await setup();
    const start_hour = await cart();
    const handoff = body(await tools.checkout_booking({booking_id: 'b1'}, ALICE));
    const courtCents = Math.round(COURTS['court-1'].hourlyCents * 1.25);
    const total = courtCents + 2 * RENTALS.racket.unitCents;
    expect(handoff).toMatchObject({status: 'payment_required', maximum_total_cents: total});
    expect(courtsOf(club.availability(DATE))[0]!.slots.find((s) => s.start_hour === start_hour)!.available).toBe(true);

    await processor.approve(processor.only().checkoutId);
    const booked = await tools.checkout_booking({booking_id: 'b1'}, ALICE);
    expect(body(booked)).toMatchObject({status: 'confirmed', confirmation: expect.stringMatching(/^RRC-/), total_cents: total});
    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents]).sort()).toEqual(
      [[`court:court-1:${DATE}:${start_hour}:1`, courtCents], ['rental:racket', 2 * RENTALS.racket.unitCents]].sort(),
    );
    expect(held.state).toBe('closed');
    expect(held.closed?.proofHash).toMatch(/^sha256:/);
    expect(courtsOf(club.availability(DATE))[0]!.slots.find((s) => s.start_hour === start_hour)!.available).toBe(false);
    expect(body(await tools.checkout_booking({booking_id: 'b1'}, ALICE))).toMatchObject({error: 'checkout_closed'});
  });

  it('re-checks live prices and availability before it freezes, and names what changed', async () => {
    const {processor, tools, cart} = await setup();
    const start_hour = await cart(ALICE);
    await cart(BOB, 'b2');
    await tools.checkout_booking({booking_id: 'b2'}, BOB);
    await processor.approve(processor.only().checkoutId);
    await tools.checkout_booking({booking_id: 'b2'}, BOB);

    const changed = await tools.checkout_booking({booking_id: 'b1'}, ALICE);
    expect(changed.isError).toBeUndefined();
    expect(body(changed)).toMatchObject({
      status: 'cart_changed',
      problems: [{line_item_id: `court:court-1:${DATE}:${start_hour}:1`, problem: 'slot_unavailable'}],
      next_step: expect.stringContaining('remove_item'),
    });
    expect(processor.checkouts.size).toBe(1);
  });

  it('cancels the checkout when a slot is taken between approval and booking', async () => {
    const {processor, tools, club, cart} = await setup();
    const start_hour = await cart();
    await tools.checkout_booking({booking_id: 'b1'}, ALICE);
    await processor.approve(processor.only().checkoutId);
    club.reserve('chk_other', [{courtId: 'court-1', date: DATE, startHour: start_hour, hours: 1}]);
    expect(body(await tools.checkout_booking({booking_id: 'b1'}, ALICE))).toMatchObject({error: 'slot_unavailable'});
    expect(processor.only()).toMatchObject({state: 'cancelled', charges: []});
  });

  it('keeps each cart to its caller', async () => {
    const {tools, cart} = await setup();
    await cart(ALICE);
    expect(body(await tools.view_booking({booking_id: 'b1'}, BOB))).toMatchObject({lines: [], total_cents: 0});
    await expect(tools.add_rental({booking_id: 'b1', request_id: 'r1', item: 'racket', quantity: 1}, {caller: null})).rejects.toThrow(/caller_unauthenticated/);
  });

  it('starts from readTemplateConfig and serves demo sessions', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain('callerResolver(requestAuthenticator(config))');
    expect(server).toContain('bookingTools(lane, club)');
    expect(server).toContain('server.use(demoSessions())');
    expect(server).not.toContain('console.');
    expect(server).not.toMatch(/localhost/);
  });
});
