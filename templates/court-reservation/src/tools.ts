import {computeProofHash, defineLineItem, type LanePayments, type McpToolResult, type QuoteSnapshot} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {COURTS, RENTALS, courtLineId, slotOfLine, type Club, type CourtId, type RentalId, type Slot} from './club.js';

const BOOKING_ID = z.string().min(1).describe('Your id for this booking. Pass the same id to every tool of the booking and to the retry after approval.');
const REQUEST_ID = z.string().min(1).describe('A new id for each add. Send the same id only when you retry the same add, so a retry adds the item once.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('The day to play, YYYY-MM-DD, from today to 30 days ahead.');

export const checkAvailability = {
  name: 'check_availability',
  description: 'List every court of Riverside Racquet Club for a day with its one-hour slots, the price of each slot and whether it is open. Peak hours (17:00 to 21:00) cost 25% more. Free.',
  schema: z.object({date: DATE}),
};

export const addCourt = {
  name: 'add_court',
  description: 'Add a court reservation of 1 to 3 consecutive hours to a booking. The price is the sum of the hourly prices of check_availability.',
  schema: z.object({
    booking_id: BOOKING_ID,
    request_id: REQUEST_ID,
    court_id: z.enum(Object.keys(COURTS) as [CourtId, ...CourtId[]]),
    date: DATE,
    start_hour: z.number().int().min(7).max(21).describe('The first hour, 7 to 21 (24-hour clock).'),
    hours: z.number().int().min(1).max(3).default(1),
  }),
};

export const addRental = {
  name: 'add_rental',
  description: `Add rentals to a booking: ${Object.entries(RENTALS)
    .map(([id, r]) => `${id} (${r.title}, $${(r.unitCents / 100).toFixed(2)} each)`)
    .join(', ')}.`,
  schema: z.object({
    booking_id: BOOKING_ID,
    request_id: REQUEST_ID,
    item: z.enum(Object.keys(RENTALS) as [RentalId, ...RentalId[]]),
    quantity: z.number().int().min(1).max(8).default(1),
  }),
};

export const removeItem = {
  name: 'remove_item',
  description: 'Remove one line from a booking that is not checked out, by its line_item_id from view_booking.',
  schema: z.object({booking_id: BOOKING_ID, line_item_id: z.string().min(1)}),
};

export const viewBooking = {
  name: 'view_booking',
  description: 'Show the lines, the total and the status of a booking. Free.',
  schema: z.object({booking_id: BOOKING_ID}),
};

export const checkoutBooking = {
  name: 'checkout_booking',
  description:
    'Check out a booking: re-checks every price and slot, then asks the buyer to approve the total once. The first call answers payment_required; call again with the same booking_id after the buyer approves to confirm the reservation.',
  schema: z.object({booking_id: BOOKING_ID}),
};

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

const schemaOf = (schema: z.ZodType) => z.toJSONSchema(schema) as Record<string, unknown>;

const view = (bookingId: string, snapshot: QuoteSnapshot, status = 'open') => ({
  booking_id: bookingId,
  status,
  lines: snapshot.lineItems.map((l) => ({id: l.id, title: l.title, quantity: l.quantity, price_cents: l.price.expectedCents})),
  total_cents: snapshot.expectedTotalCents,
});

const hhmm = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

function problemsOf(club: Club, snapshot: QuoteSnapshot) {
  return snapshot.lineItems.flatMap((line) => {
    const slot = slotOfLine(line.id);
    const rental = line.id.startsWith('rental:') ? RENTALS[line.id.slice('rental:'.length) as RentalId] : undefined;
    const live = slot ? club.priceOf(slot) : rental ? rental.unitCents * line.quantity : null;
    if (live === null) return [{line_item_id: line.id, problem: 'slot_unavailable'}];
    return live === line.price.expectedCents ? [] : [{line_item_id: line.id, problem: 'price_changed', was_cents: line.price.expectedCents, now_cents: live}];
  });
}

export function bookingTools<Ctx>(lane: LanePayments<Ctx>, club: Club) {
  return {
    check_availability: async (args: z.output<typeof checkAvailability.schema>, _ctx?: Ctx): Promise<McpToolResult> => {
      const day = club.availability(args.date);
      return text(day, 'error' in day);
    },
    add_court: lane.tool<z.input<typeof addCourt.schema>>({name: addCourt.name, description: addCourt.description, inputSchema: schemaOf(addCourt.schema)}, async (args, ctx) => {
      const slot: Slot = {courtId: args.court_id, date: args.date, startHour: args.start_hour, hours: args.hours ?? 1};
      const id = courtLineId(slot);
      const quote = ctx.quote(args.booking_id);
      const current = await quote.items();
      const overlaps = current.lineItems.some((l) => {
        const other = slotOfLine(l.id);
        return other && l.id !== id && other.courtId === slot.courtId && other.date === slot.date && other.startHour < slot.startHour + slot.hours && slot.startHour < other.startHour + other.hours;
      });
      if (overlaps) return text({error: 'already_in_cart', message: 'An overlapping hour of this court is already in the booking.'}, true);
      const cents = club.priceOf(slot);
      if (cents === null) return text({error: 'slot_unavailable', court_id: slot.courtId, date: slot.date, start_hour: slot.startHour, next_step: 'Call check_availability and pick an open slot.'}, true);
      if (current.lineItems.some((l) => l.id === id)) return view(args.booking_id, current);
      const item = defineLineItem({id, title: `${COURTS[slot.courtId].name}, ${slot.date} ${hhmm(slot.startHour)} to ${hhmm(slot.startHour + slot.hours)}`});
      return view(args.booking_id, await quote.add({item, price: cents, idempotencyKey: `add_court:${args.request_id}`}));
    }),
    add_rental: lane.tool<z.input<typeof addRental.schema>>({name: addRental.name, description: addRental.description, inputSchema: schemaOf(addRental.schema)}, async (args, ctx) => {
      const rental = RENTALS[args.item];
      const quantity = args.quantity ?? 1;
      const item = defineLineItem({id: `rental:${args.item}`, title: rental.title, description: rental.description});
      return view(args.booking_id, await ctx.quote(args.booking_id).add({item, quantity, price: rental.unitCents * quantity, idempotencyKey: `add_rental:${args.request_id}`}));
    }),
    remove_item: lane.tool<z.output<typeof removeItem.schema>>({name: removeItem.name, description: removeItem.description, inputSchema: schemaOf(removeItem.schema)}, async (args, ctx) =>
      view(args.booking_id, await ctx.quote(args.booking_id).remove({lineItemId: args.line_item_id})),
    ),
    view_booking: lane.tool<z.output<typeof viewBooking.schema>>({name: viewBooking.name, description: viewBooking.description, inputSchema: schemaOf(viewBooking.schema)}, async (args, ctx) => {
      const state = await ctx.quote(args.booking_id).status();
      return view(args.booking_id, state.quote, state.status);
    }),
    checkout_booking: lane.tool<z.output<typeof checkoutBooking.schema>>(
      {name: checkoutBooking.name, description: checkoutBooking.description, inputSchema: schemaOf(checkoutBooking.schema)},
      async (args, ctx) => {
        const quote = ctx.quote(args.booking_id);
        const state = await quote.status();
        if (state.status === 'open') {
          if (state.quote.lineItems.length === 0) return text({error: 'empty_booking', next_step: 'Call add_court first.'}, true);
          const problems = problemsOf(club, state.quote);
          if (problems.length > 0) {
            return text({status: 'cart_changed', problems, next_step: 'Call remove_item for each line in problems, add an open slot with add_court if you want one, then call checkout_booking again.'});
          }
        }
        await quote.freeze({tool: checkoutBooking.name, args});
        const paid = await quote.checkout();
        const lines = paid.snapshot.cart.line_items;
        const slots = lines.flatMap((l) => slotOfLine(l.id) ?? []);
        const reserved = club.reserve(paid.checkoutId, slots);
        if (!reserved.ok) {
          await quote.cancel({reason: 'slot_unavailable'});
          return text({error: 'slot_unavailable', taken: reserved.taken.map(courtLineId), next_step: 'The hold is released. Start a new booking with an open slot.'}, true);
        }
        for (const line of lines) await paid.emitCharge({lineItemId: line.id, idempotencyKey: `${paid.checkoutId}:${line.id}`});
        const confirmation = {
          status: 'confirmed',
          confirmation: club.confirmation(paid.checkoutId),
          booking_id: args.booking_id,
          reservations: slots.map((s) => ({court: COURTS[s.courtId].name, date: s.date, from: hhmm(s.startHour), to: hhmm(s.startHour + s.hours)})),
          total_cents: lines.reduce((sum, l) => sum + l.price.expectedCents, 0),
        };
        return paid.withReceipt({proofHash: await computeProofHash(confirmation), content: [{type: 'text', text: JSON.stringify(confirmation)}]});
      },
    ),
  };
}
