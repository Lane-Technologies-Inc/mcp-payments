import {createHash} from 'node:crypto';

export const CLUB = {name: 'Riverside Racquet Club', open: '07:00', close: '22:00', confirmationPrefix: 'RRC'} as const;

export const COURTS = {
  'court-1': {name: 'Court 1', sport: 'tennis', surface: 'hard', indoor: true, hourlyCents: 4800},
  'court-2': {name: 'Court 2', sport: 'tennis', surface: 'hard', indoor: false, hourlyCents: 3200},
  'court-3': {name: 'Court 3', sport: 'tennis', surface: 'clay', indoor: false, hourlyCents: 3600},
  'pickleball-a': {name: 'Pickleball A', sport: 'pickleball', surface: 'sport court', indoor: false, hourlyCents: 2400},
} as const;
export type CourtId = keyof typeof COURTS;

export const RENTALS = {
  racket: {title: 'Racket rental', unitCents: 600, description: 'One racket or paddle for the session.'},
  balls: {title: 'Can of 3 balls', unitCents: 500, description: 'A new can of three balls.'},
  lights: {title: 'Court lights', unitCents: 1000, description: 'Lights for one outdoor court-hour after sunset.'},
} as const;
export type RentalId = keyof typeof RENTALS;

export type Slot = {courtId: CourtId; date: string; startHour: number; hours: number};

const FIRST_HOUR = 7;
const LAST_START = 21;
const PEAK = {from: 17, to: 20, factor: 1.25};
const BOOKING_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

export const isCourt = (id: string): id is CourtId => Object.hasOwn(COURTS, id);
const hourCents = (courtId: CourtId, hour: number) => Math.round(COURTS[courtId].hourlyCents * (hour >= PEAK.from && hour <= PEAK.to ? PEAK.factor : 1));
const keyOf = (courtId: string, date: string, hour: number) => `${courtId}|${date}|${hour}`;
const prebooked = (courtId: string, date: string, hour: number) => createHash('sha256').update(keyOf(courtId, date, hour)).digest()[0]! < 77;

export const courtLineId = (s: Slot) => `court:${s.courtId}:${s.date}:${s.startHour}:${s.hours}`;

export function slotOfLine(lineItemId: string): Slot | null {
  const m = /^court:([a-z0-9-]+):(\d{4}-\d{2}-\d{2}):(\d{1,2}):(\d)$/.exec(lineItemId);
  return m && isCourt(m[1]!) ? {courtId: m[1], date: m[2]!, startHour: Number(m[3]), hours: Number(m[4])} : null;
}

export type Club = ReturnType<typeof createClub>;

export function createClub(now: () => Date = () => new Date()) {
  const held = new Map<string, string>();

  const inWindow = (date: string) => {
    const at = Date.parse(`${date}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== date) return false;
    const today = Date.parse(`${now().toISOString().slice(0, 10)}T00:00:00.000Z`);
    return at >= today && at <= today + BOOKING_WINDOW_DAYS * DAY_MS;
  };
  const free = (courtId: CourtId, date: string, hour: number, checkoutId?: string) => {
    const holder = held.get(keyOf(courtId, date, hour));
    return !prebooked(courtId, date, hour) && (holder === undefined || holder === checkoutId);
  };
  const hoursOf = (s: Slot) => Array.from({length: s.hours}, (_, i) => s.startHour + i);

  return {
    inWindow,
    availability(date: string) {
      if (!inWindow(date)) return {error: 'date_out_of_range', date, bookable: `today to ${BOOKING_WINDOW_DAYS} days ahead`};
      return {
        club: CLUB.name,
        date,
        open: CLUB.open,
        close: CLUB.close,
        courts: (Object.keys(COURTS) as CourtId[]).map((courtId) => ({
          court_id: courtId,
          name: COURTS[courtId].name,
          sport: COURTS[courtId].sport,
          surface: COURTS[courtId].surface,
          indoor: COURTS[courtId].indoor,
          slots: Array.from({length: LAST_START - FIRST_HOUR + 1}, (_, i) => FIRST_HOUR + i).map((hour) => ({
            start_hour: hour,
            price_cents: hourCents(courtId, hour),
            available: free(courtId, date, hour),
          })),
        })),
      };
    },
    priceOf(s: Slot, checkoutId?: string): number | null {
      if (!inWindow(s.date) || s.startHour < FIRST_HOUR || s.startHour + s.hours - 1 > LAST_START) return null;
      const hours = hoursOf(s);
      return hours.every((h) => free(s.courtId, s.date, h, checkoutId)) ? hours.reduce((sum, h) => sum + hourCents(s.courtId, h), 0) : null;
    },
    reserve(checkoutId: string, slots: readonly Slot[]): {ok: true} | {ok: false; taken: Slot[]} {
      const taken = slots.filter((s) => hoursOf(s).some((h) => !free(s.courtId, s.date, h, checkoutId)));
      if (taken.length > 0) return {ok: false, taken};
      for (const s of slots) for (const h of hoursOf(s)) held.set(keyOf(s.courtId, s.date, h), checkoutId);
      return {ok: true};
    },
    confirmation(checkoutId: string) {
      return `${CLUB.confirmationPrefix}-${createHash('sha256').update(checkoutId).digest('hex').slice(0, 8).toUpperCase()}`;
    },
  };
}
