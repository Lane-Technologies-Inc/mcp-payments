/**
 * @file Real Rec.us court booking backend combining live `api.rec.us` REST calls, optional Browser Use v4 checkout
 * automation (`https://www.rec.us/cart/checkout`), local add-on catalog definitions, and a reservation/evidence ledger.
 */

import {randomUUID} from 'node:crypto';
import {defineLineItem, type JsonExtensions, type LineItemDefinition, type ProofEvidence} from '@getonlane/mcp-payments';
import {
  BrowserUseClient,
  BrowserUseError,
  extractRecSessionFromCdp,
  type CdpSocketLike,
  type RecCheckoutRunOutcome,
} from './browser-use.js';
import {DEFAULT_REC_API_BASE, DEFAULT_REC_ORG_SLUG} from './config.js';
import {
  REC_CHECKOUT_URL,
  REC_LOCATIONS_URL,
  REC_PAYMENT_METHODS_URL,
  RecApiClient,
  RecAuthExpired,
  RecError,
  RecObstructed,
  RecSlotTaken,
  deriveBookableSlots,
  deriveSlotsFromSchedule,
  exchangeRecPassword,
  extractLocationRules,
  isRecSessionExpired,
  isSmsVerifiedRecently,
  locationOf,
  parseIsoDate,
  publishedDaysOf,
  refreshRecSession,
  sqlLocalTimestamp,
  toMinutes,
  type RecBookableSlot,
  type RecBookingRow,
  type RecHold,
  type RecLocationRules,
  type RecSavedPaymentMethod,
  type RecSession,
  type RecVenueSummary,
} from './rec-api.js';

/** Supported optional add-on identifiers that can be staged onto a booking billing session. */
export type AddonId = 'court-lights' | 'paddle-kit' | 'racket-kit' | 'ball-machine' | 'guest-pass';

/** Fulfillment path taken when confirming a paid booking. */
export type FulfillmentMode =
  | 'sandbox_local'
  | 'rec_api_free'
  | 'rec_api_saved_card'
  | 'rec_api_hold'
  | 'rec_api_rehearsal'
  | 'browser_use_rehearsal'
  | 'browser_use_commit';

/** One optional equipment rental, lighting fee, or guest pass add-on. */
export type BookingAddon = {
  readonly id: AddonId;
  readonly lineItemId: string;
  readonly title: string;
  readonly description: string;
  readonly unitPriceCents: number;
  readonly lineItem: LineItemDefinition;
};

/** Coordinates stored inside a signed AP2 `CartMandate` line item `extensions` object for one Rec.us court slot. */
export type StagedCourtSlot = {
  readonly lineItemId: string;
  readonly locationId: string;
  readonly venueName: string;
  readonly courtId: string;
  readonly courtSportId: string;
  readonly courtNumber: string;
  readonly sport: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly durationMinutes: number;
  readonly priceCents: number;
};

/** One confirmed add-on line stored on a reservation. */
export type BookedAddon = {
  readonly addonId: AddonId;
  readonly lineItemId: string;
  readonly title: string;
  readonly quantity: number;
  readonly priceCents: number;
};

/** One persisted court reservation bound to a Lane billing session checkout and upstream Rec.us state. */
export type Reservation = {
  readonly reservationId: string;
  readonly confirmationCode: string;
  readonly ownerSub: string;
  readonly sessionId: string;
  readonly checkoutId: string;
  readonly orderId: string;
  readonly status: 'confirmed' | 'cancelled';
  readonly fulfillmentMode: FulfillmentMode;
  readonly recOrderId: string | null;
  readonly recOrderItemIds: readonly string[];
  readonly recBookingId: string | null;
  readonly recCheckoutUrl: string | null;
  readonly browserUseRunId: string | null;
  readonly releasedHoldItems: readonly string[];
  readonly playerName: string | null;
  readonly buyerEmail: string | null;
  readonly notes: string | null;
  readonly slots: readonly StagedCourtSlot[];
  readonly addOns: readonly BookedAddon[];
  readonly totalCents: number;
  readonly currency: 'USD';
  readonly confirmedAt: string;
  readonly cancelledAt: string | null;
  readonly cancelReason: string | null;
  readonly reversalId: string | null;
  readonly evidence: ProofEvidence | null;
};

/** Filters accepted when searching parks via `api.rec.us`. */
export type VenueSearchFilter = {
  readonly query?: string;
  readonly city?: string;
  readonly sport?: string;
  readonly limit?: number;
  readonly offset?: number;
};

/** Filters accepted when checking live court availability at one Rec.us park. */
export type AvailabilityQuery = {
  readonly locationId: string;
  readonly date: string;
  readonly courtId?: string;
  readonly sport?: string;
  readonly startAfter?: string;
  readonly endBefore?: string;
};

/** Result of checking live availability at one Rec.us park. */
export type AvailabilityResult = {
  readonly locationId: string;
  readonly venueName: string;
  readonly address: string;
  readonly city: string;
  readonly timezone: string;
  readonly hoursOfOperation: string;
  readonly imageUrl: string;
  readonly date: string;
  readonly availabilityVerified: boolean;
  readonly sportFilterApplied: boolean;
  readonly walkUpCourts: readonly string[];
  readonly publishedDates: readonly string[];
  readonly slots: readonly RecBookableSlot[];
};

/** Input for quoting and validating a single Rec.us court slot before staging it onto a billing session. */
export type QuoteSlotInput = {
  readonly locationId: string;
  readonly courtId: string;
  readonly courtSportId?: string;
  readonly sport?: string;
  readonly date: string;
  readonly startTime: string;
  readonly durationMinutes?: number;
};

/** Result of validating and quoting a single Rec.us court slot. */
export type QuoteSlotResult =
  | {readonly ok: true; readonly slot: StagedCourtSlot; readonly lineItem: LineItemDefinition}
  | {readonly ok: false; readonly error: string; readonly message: string};

/** Input for fulfilling a Lane-paid booking against `api.rec.us` and optional Browser Use v4. */
export type FulfillBookingInput = {
  readonly ownerSub: string;
  readonly sessionId: string;
  readonly checkoutId: string;
  readonly orderId: string;
  readonly playerName: string | null;
  readonly buyerEmail: string | null;
  readonly notes: string | null;
  readonly slots: readonly StagedCourtSlot[];
  readonly addOns: readonly BookedAddon[];
  readonly totalCents: number;
};

/** Result of attempting to fulfill a paid booking. */
export type FulfillBookingResult =
  | {readonly ok: true; readonly reservation: Reservation}
  | {readonly ok: false; readonly error: string; readonly message: string; readonly payCommitted?: boolean};

/** Outcome of inspecting or performing Rec.us mobile SMS verification. */
export type SmsVerificationResult = {
  readonly ok: boolean;
  readonly action: 'status' | 'send' | 'verify';
  readonly verifiedRecently?: boolean;
  readonly participantUserId?: string | null;
  readonly message: string;
};

/** Live Rec.us account, session, SMS, and saved-card readiness summary. */
export type RecAccountStatus = {
  readonly authenticated: boolean;
  readonly sessionSource: 'none' | 'firebase_password' | 'id_token' | 'refresh_token' | 'cdp_browser' | 'browser_use_profile';
  readonly recUserId: string | null;
  readonly email: string | null;
  readonly hasCardOnFile: boolean;
  readonly savedPaymentMethods: readonly RecSavedPaymentMethod[];
  readonly smsVerifiedRecently: boolean;
  readonly commitMode: boolean;
  readonly signInUrl: string;
  readonly addCardUrl: string;
  readonly message: string;
};

/** Options for constructing `createRecCourtBackend`. */
export type RecCourtBackendOptions = {
  readonly recApiBase?: string | URL;
  readonly recOrgSlug?: string;
  readonly recRegionId?: string;
  readonly recEmail?: string;
  readonly recPassword?: string;
  readonly recFirebaseApiKey?: string;
  readonly recIdToken?: string;
  readonly recRefreshToken?: string;
  readonly recLocalId?: string;
  readonly recCdpUrl?: string;
  readonly recPaymentMethodId?: string;
  readonly recCommitBooking?: boolean;
  readonly recHoldOnly?: boolean;
  readonly browserUse?: BrowserUseClient;
  readonly recClient?: RecApiClient;
  readonly addOns?: readonly BookingAddon[];
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: (url: string) => CdpSocketLike;
  readonly now?: () => Date;
};

/** Live court booking backend contract consumed by `createRecCourtServer`. */
export type RecCourtBackend = {
  readonly addOns: readonly BookingAddon[];
  readonly recApiBase: string;
  readonly recOrgSlug: string;
  readonly recAuthConfigured: boolean;
  readonly browserUseConfigured: boolean;
  readonly commitMode: boolean;
  getAddon(addonId: AddonId): BookingAddon | null;
  searchVenues(filter?: VenueSearchFilter): Promise<{
    readonly venues: readonly RecVenueSummary[];
    readonly totalCount: number;
    readonly truncated: boolean;
  }>;
  getVenueSummary(locationId: string): Promise<{readonly locationId: string; readonly venueName: string; readonly address: string} | null>;
  checkAvailability(query: AvailabilityQuery): Promise<AvailabilityResult | null>;
  quoteSlot(input: QuoteSlotInput): Promise<QuoteSlotResult>;
  fulfillPaidBooking(input: FulfillBookingInput): Promise<FulfillBookingResult>;
  recordEvidence(checkoutId: string, evidence: ProofEvidence): void;
  getReservation(reservationId: string): Reservation | null;
  getReservationByCheckout(checkoutId: string): Reservation | null;
  listReservations(ownerSub: string, status?: 'confirmed' | 'cancelled' | 'all'): readonly Reservation[];
  listUpstreamBookings(): Promise<readonly RecBookingRow[]>;
  cancelUpstreamBooking(reservation: Reservation): Promise<{readonly ok: true} | {readonly ok: false; readonly message: string}>;
  markReservationCancelled(
    reservationId: string,
    details: {readonly reversalId: string; readonly reason: string},
  ): Reservation | null;
  manageSmsVerification(action: 'status' | 'send' | 'verify', code?: string): Promise<SmsVerificationResult>;
  getAccountStatus(): Promise<RecAccountStatus>;
};

/** Fixed price in integer cents for a same-day open-play drop-in day pass ($10.00). */
export const DAY_PASS_PRICE_CENTS = 1000;

/** Line item definition for the single-call fixed-price open-play day pass. */
export const DAY_PASS: LineItemDefinition = defineLineItem({
  id: 'open-play-day-pass',
  title: 'Open-Play Drop-In Day Pass',
  description: 'Same-day drop-in open-play pass for one recreation facility.',
});

const ADDON_LINE_ID_RE = /^addon:([a-z0-9-]+)$/;
const MAX_PRICE_QUOTES = 6;

function makeAddon(id: AddonId, title: string, description: string, unitPriceCents: number): BookingAddon {
  const lineItemId = `addon:${id}`;
  return {
    id,
    lineItemId,
    title,
    description,
    unitPriceCents,
    lineItem: defineLineItem({id: lineItemId, title, description}),
  };
}

/** Optional equipment rentals, lighting, and guest pass add-ons combinable with court bookings. */
export const SAMPLE_ADDONS: readonly BookingAddon[] = Object.freeze([
  makeAddon('court-lights', 'Evening Court Lighting (per hour)', 'Overhead LED floodlights for outdoor evening play.', 600),
  makeAddon('paddle-kit', 'Pickleball Paddle & Balls Kit', 'Two composite paddles and three outdoor pickleballs.', 800),
  makeAddon('racket-kit', 'Tennis Racket & Balls Kit', 'Two loaner tennis rackets and one fresh can of balls.', 1200),
  makeAddon('ball-machine', 'Ball Machine Rental', 'Oscillating practice ball machine with 60 balls.', 1500),
  makeAddon('guest-pass', 'Non-Resident Guest Pass', 'Single-session facility pass for one non-resident guest.', 500),
]);

const ADDON_BY_ID = new Map<AddonId, BookingAddon>(SAMPLE_ADDONS.map((a) => [a.id, a]));

/** Builds a compact, deterministic billing session line item id for one Rec.us court slot. */
export function formatCourtSlotLineItemId(courtId: string, date: string, startTime: string, durationMinutes: number): string {
  const shortCourt = courtId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'court';
  const compactTime = startTime.replace(':', '');
  return `court:${shortCourt}:${date}:${compactTime}:${durationMinutes}m`;
}

/** Parses an add-on line item id back into its `AddonId`, or `null` if unknown. */
export function parseAddonLineItemId(lineItemId: string): AddonId | null {
  const m = ADDON_LINE_ID_RE.exec(lineItemId);
  if (!m) return null;
  const id = m[1] as AddonId;
  return ADDON_BY_ID.has(id) ? id : null;
}

/** Extracts `StagedCourtSlot` coordinates from a signed `CartMandate` line item's `extensions`. */
export function parseStagedCourtSlot(line: {
  readonly id: string;
  readonly price: {readonly dueNowCents: number};
  readonly extensions?: unknown;
}): StagedCourtSlot | null {
  if (!line.extensions || typeof line.extensions !== 'object' || Array.isArray(line.extensions)) return null;
  const ext = line.extensions as Record<string, unknown>;
  if (ext.kind !== 'rec_court_slot') return null;
  const str = (key: string) => (typeof ext[key] === 'string' && ext[key]!.trim().length > 0 ? ext[key]!.trim() : '');
  const locationId = str('location_id');
  const venueName = str('venue_name');
  const courtId = str('court_id');
  const courtSportId = str('court_sport_id');
  const courtNumber = str('court_number');
  const sport = str('sport') || 'court';
  const date = str('date');
  const startTime = str('start_time');
  const endTime = str('end_time');
  const durationMinutes = typeof ext.duration_minutes === 'number' && Number.isInteger(ext.duration_minutes) ? ext.duration_minutes : 0;
  if (!locationId || !courtId || !courtSportId || !date || !startTime || !endTime || durationMinutes <= 0) {
    return null;
  }
  return {
    lineItemId: line.id,
    locationId,
    venueName: venueName || locationId,
    courtId,
    courtSportId,
    courtNumber: courtNumber || courtId,
    sport,
    date,
    startTime,
    endTime,
    durationMinutes,
    priceCents: line.price.dueNowCents,
  };
}

function localSlotKeys(slot: Pick<StagedCourtSlot, 'courtId' | 'date' | 'startTime' | 'durationMinutes'>): string[] {
  const start = toMinutes(slot.startTime);
  if (start === null) return [];
  const blocks = Math.max(1, Math.ceil(slot.durationMinutes / 30));
  const keys: string[] = [];
  for (let i = 0; i < blocks; i++) {
    keys.push(`${slot.courtId}:${slot.date}:${start + i * 30}`);
  }
  return keys;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function humanObstructionMessage(err: RecObstructed, venueName: string): string {
  const codes = err.codes.map((c) => c.toUpperCase());
  if (codes.some((c) => c.includes('SMS') || c.includes('OTP') || c.includes('VERIFICATION'))) {
    return 'Rec.us requires mobile SMS verification before completing payment. Call verify_rec_sms first.';
  }
  if (codes.some((c) => c.includes('HOUSEHOLD'))) {
    return 'Rec.us requires assigning this booking to a household member on the configured account.';
  }
  if (codes.some((c) => c.includes('LIMIT') || c.includes('CAP'))) {
    return `The Rec.us account reached ${venueName}'s booking limit for this period.`;
  }
  return `Rec.us refused the hold at ${venueName} (${codes.join(', ') || 'business rule obstruction'}).`;
}

function orderItemsOf(order: Record<string, unknown>): readonly unknown[] {
  if (Array.isArray(order.items)) return order.items;
  if (Array.isArray(order.orderItems)) return order.orderItems;
  return [];
}

function extractOrderIdForHold(orders: readonly Record<string, unknown>[], holdItemIds: readonly string[]): string | null {
  const wanted = new Set(holdItemIds);
  for (const order of orders) {
    const items = orderItemsOf(order);
    const matched = items.some((item) => isRecord(item) && wanted.has(String(item.id ?? '')));
    if (matched && typeof order.id === 'string' && order.id.trim()) {
      return order.id.trim();
    }
  }
  return null;
}

function adoptPendingHold(orders: readonly Record<string, unknown>[]): RecHold | null {
  for (const order of orders) {
    const items = orderItemsOf(order);
    const ids = items
      .filter(isRecord)
      .map((item) => String(item.id ?? '').trim())
      .filter((id) => id.length > 0);
    const orderId = typeof order.id === 'string' && order.id.trim() ? order.id.trim() : null;
    if (ids.length > 0) return {orderId, orderItemIds: ids, raw: order};
  }
  return null;
}

/**
 * Builds the live Rec.us court booking backend backed by `api.rec.us` REST calls, optional Browser Use v4 checkout
 * execution, and an atomic local reservation/evidence ledger.
 */
export function createRecCourtBackend(opts: RecCourtBackendOptions = {}): RecCourtBackend {
  const recApiBase = String(opts.recApiBase ?? DEFAULT_REC_API_BASE).replace(/\/+$/, '');
  const recOrgSlug = opts.recOrgSlug?.trim() || DEFAULT_REC_ORG_SLUG;
  const recRegionId = opts.recRegionId?.trim() || undefined;
  const nowFn = opts.now ?? (() => new Date());
  const fetchFn = opts.fetchImpl ?? fetch;
  const publicClient = opts.recClient ?? new RecApiClient({apiBase: recApiBase, fetchImpl: fetchFn, now: nowFn});
  const browserUse = opts.browserUse;
  const addOns = Object.freeze([...(opts.addOns ?? SAMPLE_ADDONS)]);
  const addonMap = new Map(addOns.map((a) => [a.id, a]));

  const hasPasswordAuth = Boolean(opts.recEmail && opts.recPassword && opts.recFirebaseApiKey);
  const hasTokenAuth = Boolean(opts.recIdToken);
  const hasRefreshAuth = Boolean(opts.recRefreshToken && opts.recFirebaseApiKey);
  const hasCdpAuth = Boolean(opts.recCdpUrl);
  const hasBrowserUseSessionAuth = Boolean(browserUse && (browserUse.profileId || (opts.recEmail && opts.recPassword)));
  const recAuthConfigured = hasPasswordAuth || hasTokenAuth || hasRefreshAuth || hasCdpAuth || hasBrowserUseSessionAuth;

  let sessionSource: RecAccountStatus['sessionSource'] = opts.recIdToken
    ? 'id_token'
    : hasRefreshAuth
      ? 'refresh_token'
      : 'none';
  let cachedRecUserId: string | null = null;
  let cachedRecEmail: string | null = null;
  let cachedSession: RecSession | null =
    opts.recIdToken || hasRefreshAuth
      ? {
          idToken: opts.recIdToken ?? '',
          refreshToken: opts.recRefreshToken ?? '',
          localId: opts.recLocalId ?? '',
          email: opts.recEmail ?? '',
          expiresAtMs: opts.recIdToken ? nowFn().getTime() + 3_000_000 : 0,
          firebaseApiKey: opts.recFirebaseApiKey,
        }
      : null;

  const localBookedBlocks = new Map<string, string>();
  const reservations = new Map<string, Reservation>();
  const byCheckout = new Map<string, string>();

  const ensureAuthSession = async (): Promise<RecSession | null> => {
    if (!recAuthConfigured) return null;
    if (cachedSession && cachedSession.idToken && !isRecSessionExpired(cachedSession, nowFn().getTime())) {
      return cachedSession;
    }
    if (cachedSession?.refreshToken && cachedSession.firebaseApiKey) {
      try {
        cachedSession = await refreshRecSession({
          session: cachedSession,
          fetchImpl: fetchFn,
          nowMs: nowFn().getTime(),
        });
        if (sessionSource === 'none') sessionSource = 'refresh_token';
        return cachedSession;
      } catch (err) {
        if (err instanceof RecAuthExpired) {
          cachedSession = null;
          cachedRecUserId = null;
          cachedRecEmail = null;
        } else if (err instanceof RecError) {
          return null;
        } else {
          throw err;
        }
      }
    }
    if (opts.recEmail && opts.recPassword && opts.recFirebaseApiKey) {
      cachedSession = await exchangeRecPassword({
        email: opts.recEmail,
        password: opts.recPassword,
        firebaseApiKey: opts.recFirebaseApiKey,
        fetchImpl: fetchFn,
        nowMs: nowFn().getTime(),
      });
      sessionSource = 'firebase_password';
      cachedRecUserId = null;
      cachedRecEmail = null;
      return cachedSession;
    }
    if (opts.recCdpUrl) {
      try {
        const extracted = await extractRecSessionFromCdp(opts.recCdpUrl, {
          fetchImpl: fetchFn,
          webSocketFactory: opts.webSocketFactory,
          navigateIfNeeded: true,
        });
        if (extracted.ok) {
          cachedSession = extracted.session;
          sessionSource = 'cdp_browser';
          cachedRecUserId = null;
          cachedRecEmail = null;
          return cachedSession;
        }
      } catch (err) {
        if (!(err instanceof BrowserUseError)) throw err;
      }
    }
    if (browserUse && (browserUse.profileId || (opts.recEmail && opts.recPassword))) {
      try {
        const extracted = await browserUse.acquireRecSession({
          email: opts.recEmail,
          password: opts.recPassword,
          signInIfNeeded: Boolean(opts.recEmail && opts.recPassword),
        });
        if (extracted.ok) {
          cachedSession = extracted.session;
          sessionSource = 'browser_use_profile';
          cachedRecUserId = null;
          cachedRecEmail = null;
          return cachedSession;
        }
      } catch (err) {
        if (!(err instanceof BrowserUseError)) throw err;
      }
    }
    return cachedSession && cachedSession.idToken ? cachedSession : null;
  };

  const resolveRecUserId = async (client: RecApiClient, session: RecSession): Promise<string | null> => {
    if (cachedRecUserId) return cachedRecUserId;
    try {
      const me = await client.getMe();
      if (me?.email) cachedRecEmail = me.email;
      if (me?.id) {
        cachedRecUserId = me.id;
        return cachedRecUserId;
      }
    } catch (err) {
      if (!(err instanceof RecError)) throw err;
    }
    return session.localId || null;
  };

  const getAuthedClient = async (): Promise<{
    readonly client: RecApiClient;
    readonly session: RecSession;
    readonly recUserId: string | null;
  } | null> => {
    const session = await ensureAuthSession();
    if (!session) return null;
    const client = publicClient.withSession(session);
    const recUserId = await resolveRecUserId(client, session);
    return {client, session, recUserId};
  };

  const releaseHoldItems = async (client: RecApiClient, itemIds: readonly string[]): Promise<string[]> => {
    const released: string[] = [];
    for (const itemId of itemIds) {
      try {
        await client.releaseOrderItem(itemId);
        released.push(itemId);
      } catch (err) {
        if (!(err instanceof RecError)) throw err;
      }
    }
    return released;
  };

  const loadParkAvailability = async (
    locationId: string,
    date: string,
    filter: {readonly courtId?: string; readonly sport?: string} = {},
  ): Promise<{
    readonly rules: RecLocationRules;
    readonly slots: readonly RecBookableSlot[];
    readonly verified: boolean;
    readonly sportFilterApplied: boolean;
    readonly publishedDates: readonly string[];
  } | null> => {
    const [detail, sportNames] = await Promise.all([publicClient.getLocation(locationId, true), publicClient.listSports()]);
    if (!detail) return null;
    const rules = extractLocationRules(detail, sportNames);
    let publishedDates = publishedDaysOf(detail);
    let verified = true;
    let derived = deriveBookableSlots(detail, date, rules, {
      now: nowFn(),
      courtId: filter.courtId,
      sport: filter.sport,
      sportNames,
    });

    if (derived.slots.length === 0) {
      const allEntries = await publicClient.listAvailability({
        organizationSlug: recOrgSlug,
        regionId: recRegionId,
        publishedSites: true,
      });
      const entry = allEntries.find((e) => String(locationOf(e).id ?? '') === locationId);
      if (entry) {
        const entryDates = publishedDaysOf(entry);
        if (entryDates.length > publishedDates.length) publishedDates = entryDates;
        derived = deriveBookableSlots(entry, date, rules, {
          now: nowFn(),
          courtId: filter.courtId,
          sport: filter.sport,
          sportNames,
        });
      }
    }

    if (derived.slots.length === 0) {
      const schedule = await publicClient.getSchedule(locationId, date);
      if (schedule) {
        const fallbackSlots = deriveSlotsFromSchedule(schedule, date, rules, {
          now: nowFn(),
          courtId: filter.courtId,
          sport: filter.sport,
        });
        if (fallbackSlots.length > 0) {
          verified = false;
          derived = {slots: fallbackSlots, sportFilterApplied: true};
        }
      }
    }

    const freeSlots = derived.slots.filter((slot) => {
      if (!slot.courtId) return true;
      const keys = localSlotKeys({
        courtId: slot.courtId,
        date: slot.date,
        startTime: slot.startTime,
        durationMinutes: slot.durationMinutes,
      });
      return keys.every((k) => !localBookedBlocks.has(k));
    });

    return {
      rules,
      slots: freeSlots,
      verified,
      sportFilterApplied: derived.sportFilterApplied,
      publishedDates,
    };
  };

  const attachLivePrices = async (slots: readonly RecBookableSlot[]): Promise<readonly RecBookableSlot[]> => {
    const sampleByKey = new Map<string, RecBookableSlot>();
    for (const slot of slots) {
      const key = `${slot.courtId ?? slot.courtSportId ?? ''}:${slot.durationMinutes}`;
      if (!sampleByKey.has(key) && (slot.courtId || slot.courtSportId)) {
        sampleByKey.set(key, slot);
      }
    }
    const priceByKey = new Map<string, {readonly cents: number; readonly currency: string}>();
    const samples = [...sampleByKey.entries()].slice(0, MAX_PRICE_QUOTES);
    await Promise.all(
      samples.map(async ([key, slot]) => {
        try {
          const quote = await publicClient.quotePrice({
            siteId: slot.courtId,
            courtSportId: slot.courtSportId,
            fromLocal: sqlLocalTimestamp(slot.date, slot.startTime),
            toLocal: sqlLocalTimestamp(slot.date, slot.endTime),
          });
          if (quote && quote.purchasable) {
            priceByKey.set(key, {cents: quote.payableCents, currency: quote.currency});
          }
        } catch (err) {
          if (!(err instanceof RecError)) throw err;
        }
      }),
    );

    return slots.map((slot) => {
      const key = `${slot.courtId ?? slot.courtSportId ?? ''}:${slot.durationMinutes}`;
      const priced = priceByKey.get(key);
      if (!priced) return slot;
      return {...slot, priceCents: priced.cents, currency: priced.currency};
    });
  };

  return {
    addOns,
    recApiBase,
    recOrgSlug,
    recAuthConfigured,
    browserUseConfigured: Boolean(browserUse),
    commitMode: Boolean(opts.recCommitBooking),
    getAddon: (addonId) => addonMap.get(addonId) ?? null,

    async searchVenues(filter: VenueSearchFilter = {}) {
      const [entries, sportNames] = await Promise.all([
        publicClient.listAvailability({
          organizationSlug: recOrgSlug,
          regionId: recRegionId,
          publishedSites: true,
        }),
        publicClient.listSports(),
      ]);

      const q = filter.query?.trim().toLowerCase() ?? '';
      const cityFilter = filter.city?.trim().toLowerCase() ?? '';
      const sportFilter = filter.sport?.trim().toLowerCase() ?? '';

      const venues: RecVenueSummary[] = [];
      for (const entry of entries) {
        const rules = extractLocationRules(entry, sportNames);
        if (!rules.locationId) continue;
        const sports = [
          ...new Set(
            rules.courts
              .flatMap((c) => c.courtSportIds.map((s) => s.sportName ?? sportNames.get(s.sportId) ?? ''))
              .filter((s) => s.length > 0),
          ),
        ].sort();
        if (q) {
          const hay = `${rules.venueName} ${rules.address} ${rules.city} ${sports.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        if (cityFilter && rules.city && !rules.city.toLowerCase().includes(cityFilter)) {
          continue;
        }
        if (sportFilter && sports.length > 0 && !sports.some((s) => s.toLowerCase() === sportFilter)) {
          continue;
        }
        venues.push({
          locationId: rules.locationId,
          venueName: rules.venueName,
          city: rules.city,
          address: rules.address,
          hoursOfOperation: rules.hoursOfOperation,
          timezone: rules.tzName,
          imageUrl: rules.imageUrl,
          reservableCourtsCount: rules.courts.filter((c) => c.reservable).length,
          walkUpCourts: rules.courts
            .filter((c) => !c.reservable && c.courtNumber)
            .map((c) => c.courtNumber)
            .sort(),
          sports,
          publishedDates: publishedDaysOf(entry),
        });
      }

      venues.sort((a, b) => a.venueName.localeCompare(b.venueName) || a.locationId.localeCompare(b.locationId));
      const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
      const offset = Math.max(0, filter.offset ?? 0);
      const page = venues.slice(offset, offset + limit);
      return {
        venues: page,
        totalCount: venues.length,
        truncated: offset + page.length < venues.length,
      };
    },

    async getVenueSummary(locationId: string) {
      const detail = await publicClient.getLocation(locationId, true);
      if (!detail) return null;
      const rules = extractLocationRules(detail);
      if (!rules.locationId) return null;
      return {
        locationId: rules.locationId,
        venueName: rules.venueName,
        address: rules.address,
      };
    },

    async checkAvailability(query: AvailabilityQuery) {
      if (!parseIsoDate(query.date)) return null;
      const loaded = await loadParkAvailability(query.locationId, query.date, {
        courtId: query.courtId,
        sport: query.sport,
      });
      if (!loaded) return null;

      const minStart = query.startAfter ? toMinutes(query.startAfter) : null;
      const maxEnd = query.endBefore ? toMinutes(query.endBefore) : null;
      const filtered = loaded.slots.filter((slot) => {
        const startMin = toMinutes(slot.startTime);
        const endMin = slot.endTime === '24:00' ? 24 * 60 : toMinutes(slot.endTime);
        if (startMin === null || endMin === null) return false;
        if (minStart !== null && startMin < minStart) return false;
        if (maxEnd !== null && endMin > maxEnd) return false;
        return true;
      });
      const priced = await attachLivePrices(filtered);

      return {
        locationId: loaded.rules.locationId,
        venueName: loaded.rules.venueName,
        address: loaded.rules.address,
        city: loaded.rules.city,
        timezone: loaded.rules.tzName,
        hoursOfOperation: loaded.rules.hoursOfOperation,
        imageUrl: loaded.rules.imageUrl,
        date: query.date,
        availabilityVerified: loaded.verified,
        sportFilterApplied: loaded.sportFilterApplied,
        walkUpCourts: loaded.rules.courts
          .filter((c) => !c.reservable && c.courtNumber)
          .map((c) => c.courtNumber)
          .sort(),
        publishedDates: loaded.publishedDates,
        slots: priced,
      };
    },

    async quoteSlot(input: QuoteSlotInput): Promise<QuoteSlotResult> {
      if (!parseIsoDate(input.date)) {
        return {ok: false, error: 'invalid_date', message: `"${input.date}" is not a valid YYYY-MM-DD calendar date.`};
      }
      if (toMinutes(input.startTime) === null) {
        return {ok: false, error: 'invalid_start_time', message: `"${input.startTime}" must use 24-hour HH:MM format.`};
      }
      const loaded = await loadParkAvailability(input.locationId, input.date, {
        courtId: input.courtId,
        sport: input.sport,
      });
      if (!loaded) {
        return {
          ok: false,
          error: 'location_not_found',
          message: `Unknown Rec.us location_id "${input.locationId}". Call search_courts to list live parks.`,
        };
      }

      const matching = loaded.slots.filter(
        (s) =>
          s.courtId === input.courtId &&
          s.startTime === input.startTime &&
          (input.durationMinutes === undefined || s.durationMinutes === input.durationMinutes) &&
          (!input.courtSportId || s.courtSportId === input.courtSportId),
      );

      if (matching.length === 0) {
        const alternates = [...new Set(loaded.slots.map((s) => `${s.courtNumber} ${s.startTime}-${s.endTime}`))].slice(0, 6);
        const hint = alternates.length > 0 ? ` Open slots on ${input.date}: ${alternates.join(', ')}.` : '';
        return {
          ok: false,
          error: 'slot_unavailable',
          message: `Requested slot (${input.date} ${input.startTime}) on court "${input.courtId}" at ${loaded.rules.venueName} is not currently bookable.${hint}`,
        };
      }

      const chosen = matching[0]!;
      if (!chosen.courtId || !chosen.courtSportId) {
        return {
          ok: false,
          error: 'court_sport_unresolved',
          message: `Could not resolve Rec.us court_sport_id for ${chosen.courtNumber} at ${loaded.rules.venueName}.`,
        };
      }

      const quote = await publicClient.quotePrice({
        siteId: chosen.courtId,
        courtSportId: chosen.courtSportId,
        fromLocal: sqlLocalTimestamp(chosen.date, chosen.startTime),
        toLocal: sqlLocalTimestamp(chosen.date, chosen.endTime),
      });
      if (!quote || !quote.purchasable || quote.payableCents <= 0) {
        return {
          ok: false,
          error: 'price_unavailable',
          message: `Could not confirm a positive live price from api.rec.us for ${chosen.courtNumber} on ${chosen.date} ${chosen.startTime}-${chosen.endTime}.`,
        };
      }

      const lineItemId = formatCourtSlotLineItemId(chosen.courtId, chosen.date, chosen.startTime, chosen.durationMinutes);
      const sportLabel = chosen.sportName ?? input.sport ?? 'court';
      const staged: StagedCourtSlot = {
        lineItemId,
        locationId: loaded.rules.locationId,
        venueName: loaded.rules.venueName,
        courtId: chosen.courtId,
        courtSportId: chosen.courtSportId,
        courtNumber: chosen.courtNumber,
        sport: sportLabel,
        date: chosen.date,
        startTime: chosen.startTime,
        endTime: chosen.endTime,
        durationMinutes: chosen.durationMinutes,
        priceCents: quote.payableCents,
      };
      const extensions: JsonExtensions = {
        kind: 'rec_court_slot',
        location_id: staged.locationId,
        venue_name: staged.venueName,
        court_id: staged.courtId,
        court_sport_id: staged.courtSportId,
        court_number: staged.courtNumber,
        sport: staged.sport,
        date: staged.date,
        start_time: staged.startTime,
        end_time: staged.endTime,
        duration_minutes: staged.durationMinutes,
      };
      const lineItem = defineLineItem({
        id: lineItemId,
        title: `${staged.venueName} — ${staged.courtNumber} (${staged.date} ${staged.startTime}-${staged.endTime})`,
        description: `${staged.durationMinutes}-minute ${staged.sport} court reservation at ${staged.venueName}.`,
        extensions,
      });

      return {ok: true, slot: staged, lineItem};
    },

    async fulfillPaidBooking(input: FulfillBookingInput): Promise<FulfillBookingResult> {
      const existingId = byCheckout.get(input.checkoutId);
      if (existingId) {
        return {ok: true, reservation: reservations.get(existingId)!};
      }

      const neededLocalKeys = new Set<string>();
      for (const slot of input.slots) {
        const keys = localSlotKeys(slot);
        if (keys.length === 0) {
          return {ok: false, error: 'slot_unavailable', message: `Invalid slot time "${slot.startTime}".`};
        }
        for (const key of keys) {
          if (neededLocalKeys.has(key) || localBookedBlocks.has(key)) {
            return {
              ok: false,
              error: 'slot_unavailable',
              message: `${slot.courtNumber} at ${slot.venueName} on ${slot.date} (${slot.startTime}-${slot.endTime}) is already reserved.`,
            };
          }
          neededLocalKeys.add(key);
        }

        const verified = await this.quoteSlot({
          locationId: slot.locationId,
          courtId: slot.courtId,
          courtSportId: slot.courtSportId,
          date: slot.date,
          startTime: slot.startTime,
          durationMinutes: slot.durationMinutes,
        });
        if (!verified.ok) {
          return {ok: false, error: verified.error, message: verified.message};
        }
        if (verified.slot.priceCents > slot.priceCents) {
          return {
            ok: false,
            error: 'price_increased',
            message: `Live Rec.us price for ${slot.courtNumber} rose to $${(verified.slot.priceCents / 100).toFixed(2)}, above the approved $${(slot.priceCents / 100).toFixed(2)}.`,
          };
        }
      }

      let fulfillmentMode: FulfillmentMode = 'sandbox_local';
      let recOrderId: string | null = null;
      let recOrderItemIds: readonly string[] = [];
      let recBookingId: string | null = null;
      let recCheckoutUrl: string | null = null;
      let browserUseRunId: string | null = null;
      let releasedHoldItems: readonly string[] = [];

      const authed = await getAuthedClient();
      if (authed) {
        const {client, session, recUserId} = authed;
        let participantUserId: string | undefined;
        try {
          const members = await client.getHouseholdMembers();
          const me =
            members.find((m) => String(m.firebaseUserId ?? '') === session.localId) ??
            members[0];
          if (me && typeof me.id === 'string' && me.id.trim()) {
            participantUserId = me.id.trim();
          }
        } catch (err) {
          if (!(err instanceof RecError)) throw err;
        }

        const heldItemIds: string[] = [];
        let directOrderId: string | null = null;
        let shouldReleaseHolds = false;
        let payCommitted = false;

        try {
          for (const slot of input.slots) {
            let hold: RecHold;
            try {
              hold = await client.createReservation({
                siteActivityIds: [slot.courtSportId],
                fromDate: slot.date,
                fromTime: `${slot.startTime}:00`,
                toDate: slot.date,
                toTime: `${slot.endTime}:00`,
                ...(participantUserId ? {participantUserId} : {}),
              });
            } catch (err) {
              if (err instanceof RecSlotTaken) {
                shouldReleaseHolds = true;
                return {
                  ok: false,
                  error: 'slot_unavailable',
                  message: `${slot.courtNumber} at ${slot.venueName} on ${slot.date} (${slot.startTime}-${slot.endTime}) was just taken on Rec.us.`,
                };
              }
              if (err instanceof RecObstructed) {
                shouldReleaseHolds = true;
                return {ok: false, error: 'rec_obstructed', message: humanObstructionMessage(err, slot.venueName)};
              }
              if (err instanceof RecError) {
                let currentOrders: readonly Record<string, unknown>[] = [];
                try {
                  currentOrders = await client.getCurrentOrders();
                } catch (orderErr) {
                  if (!(orderErr instanceof RecError)) throw orderErr;
                }
                const pending = adoptPendingHold(currentOrders);
                if (!pending) {
                  shouldReleaseHolds = true;
                  return {
                    ok: false,
                    error: 'rec_hold_failed',
                    message: `Could not hold ${slot.courtNumber} at ${slot.venueName} on Rec.us: ${err.message}`,
                  };
                }
                hold = pending;
              } else {
                throw err;
              }
            }
            if (hold.orderId) directOrderId = hold.orderId;
            heldItemIds.push(...hold.orderItemIds);
          }

          const orders = await client.getCurrentOrders();
          recOrderId = extractOrderIdForHold(orders, heldItemIds) ?? directOrderId;
          recOrderItemIds = [...heldItemIds];
          recCheckoutUrl = REC_CHECKOUT_URL;

          if (!recOrderId) {
            shouldReleaseHolds = true;
            return {
              ok: false,
              error: 'rec_order_missing',
              message: 'Rec.us created a court hold but no pending order appeared in /v1/orders/current.',
            };
          }

          const courtTotalCents = input.slots.reduce((sum, s) => sum + s.priceCents, 0);
          let resolvedSavedPmId = opts.recPaymentMethodId ?? null;
          if (!resolvedSavedPmId && opts.recCommitBooking && courtTotalCents > 0 && recUserId) {
            try {
              const pms = await client.listPaymentMethods(recUserId);
              const preferred = pms.find((pm) => pm.isDefault) ?? pms[0];
              if (preferred?.id) resolvedSavedPmId = preferred.id;
            } catch (pmErr) {
              if (!(pmErr instanceof RecError)) throw pmErr;
            }
          }

          if (courtTotalCents === 0) {
            await client.payOrder(recOrderId, {
              amountCents: 0,
              paymentMethodType: 'free',
              selectedOrderItemIds: heldItemIds,
            });
            fulfillmentMode = 'rec_api_free';
          } else if (opts.recCommitBooking && resolvedSavedPmId) {
            const firstSlot = input.slots[0]!;
            const distributions: Record<string, number> = {};
            if (heldItemIds.length === input.slots.length) {
              for (let i = 0; i < heldItemIds.length; i++) {
                distributions[heldItemIds[i]!] = input.slots[i]!.priceCents;
              }
            }
            let paidOrder;
            try {
              paidOrder = await client.payOrder(recOrderId, {
                amountCents: courtTotalCents,
                paymentMethodType: 'card-online',
                paymentMethodId: resolvedSavedPmId,
                selectedOrderItemIds: heldItemIds,
                distributions,
                onSession: true,
              });
            } catch (err) {
              if (err instanceof RecError) {
                if (err.status >= 400 && err.status < 500) {
                  shouldReleaseHolds = true;
                  return {
                    ok: false,
                    error: 'rec_saved_card_failed',
                    message: `Rec.us rejected saved-card payment (HTTP ${err.status}): ${err.message}`,
                  };
                }
                return {
                  ok: false,
                  error: 'rec_commit_unconfirmed',
                  message: `Rec.us saved-card payment returned an ambiguous error (${err.message}); hold was not released and payment was not retried.`,
                  payCommitted: true,
                };
              }
              throw err;
            }
            const bookingsUserId = recUserId ?? session.localId;
            if (paidOrder.succeeded) {
              payCommitted = true;
              if (bookingsUserId) {
                let liveBookings: readonly RecBookingRow[] = [];
                try {
                  liveBookings = await client.listBookings(bookingsUserId, {timeStatuses: ['future']});
                } catch (bookingErr) {
                  if (!(bookingErr instanceof RecError)) throw bookingErr;
                }
                const matched = liveBookings.find(
                  (b) => b.date === firstSlot.date && (!b.startTime || b.startTime === firstSlot.startTime),
                );
                if (matched?.bookingRef) recBookingId = matched.bookingRef;
              }
              fulfillmentMode = 'rec_api_saved_card';
            } else if (paidOrder.requiresAction && browserUse) {
              let runOutcome: RecCheckoutRunOutcome;
              try {
                runOutcome = await browserUse.completeRecCheckout({
                  orderId: recOrderId,
                  venueName: firstSlot.venueName,
                  courtNumber: firstSlot.courtNumber,
                  date: firstSlot.date,
                  startTime: firstSlot.startTime,
                  endTime: firstSlot.endTime,
                  approvedAmountCents: courtTotalCents,
                  commit: true,
                  email: opts.recEmail,
                  password: opts.recPassword,
                });
              } catch (err) {
                shouldReleaseHolds = true;
                const msg = err instanceof BrowserUseError ? err.message : String(err);
                return {ok: false, error: 'browser_use_failed', message: msg};
              }
              browserUseRunId = runOutcome.runId;
              payCommitted = runOutcome.payCommitted;
              if (!runOutcome.payCommitted) {
                shouldReleaseHolds = true;
                return {
                  ok: false,
                  error: 'rec_checkout_refused',
                  message: runOutcome.refusalReason ?? 'Saved card required additional action that was not completed; hold released.',
                };
              }
              if (bookingsUserId) {
                let liveBookings: readonly RecBookingRow[] = [];
                try {
                  liveBookings = await client.listBookings(bookingsUserId, {timeStatuses: ['future']});
                } catch (bookingErr) {
                  if (!(bookingErr instanceof RecError)) throw bookingErr;
                }
                const matched = liveBookings.find(
                  (b) => b.date === firstSlot.date && (!b.startTime || b.startTime === firstSlot.startTime),
                );
                if (matched?.bookingRef) recBookingId = matched.bookingRef;
              }
              fulfillmentMode = 'browser_use_commit';
            } else {
              shouldReleaseHolds = true;
              return {
                ok: false,
                error: 'rec_saved_card_failed',
                message: `Rec.us saved-card payment returned status "${paidOrder.transactionEventStatus ?? 'unknown'}"; hold released.`,
              };
            }
          } else if (browserUse) {
            const firstSlot = input.slots[0]!;
            let runOutcome: RecCheckoutRunOutcome;
            try {
              runOutcome = await browserUse.completeRecCheckout({
                orderId: recOrderId,
                venueName: firstSlot.venueName,
                courtNumber: firstSlot.courtNumber,
                date: firstSlot.date,
                startTime: firstSlot.startTime,
                endTime: firstSlot.endTime,
                approvedAmountCents: courtTotalCents,
                commit: Boolean(opts.recCommitBooking),
                email: opts.recEmail,
                password: opts.recPassword,
              });
            } catch (err) {
              shouldReleaseHolds = true;
              const msg = err instanceof BrowserUseError ? err.message : String(err);
              return {ok: false, error: 'browser_use_failed', message: msg};
            }

            browserUseRunId = runOutcome.runId;
            payCommitted = runOutcome.payCommitted;

            if (opts.recCommitBooking) {
              if (!runOutcome.payCommitted) {
                shouldReleaseHolds = true;
                return {
                  ok: false,
                  error: 'rec_checkout_refused',
                  message: runOutcome.refusalReason ?? 'Browser Use did not submit Rec.us checkout; hold released.',
                };
              }
              const bookingsUserId = recUserId ?? session.localId;
              if (bookingsUserId) {
                let liveBookings: readonly RecBookingRow[] = [];
                try {
                  liveBookings = await client.listBookings(bookingsUserId, {timeStatuses: ['future']});
                } catch (bookingErr) {
                  if (!(bookingErr instanceof RecError)) throw bookingErr;
                }
                const matched = liveBookings.find(
                  (b) => b.date === firstSlot.date && (!b.startTime || b.startTime === firstSlot.startTime),
                );
                if (matched?.bookingRef) recBookingId = matched.bookingRef;
              }
              if (!runOutcome.bookingConfirmed && !recBookingId) {
                return {
                  ok: false,
                  error: 'rec_commit_unconfirmed',
                  message:
                    'Browser Use submitted Rec.us payment, so the hold was not released and payment was not retried; verify the Rec.us account bookings directly.',
                  payCommitted: true,
                };
              }
              fulfillmentMode = 'browser_use_commit';
            } else {
              shouldReleaseHolds = true;
              if (!runOutcome.reachedPaymentStep) {
                return {
                  ok: false,
                  error: 'rec_rehearsal_failed',
                  message: runOutcome.refusalReason ?? 'Browser Use rehearsal did not reach the Rec.us payment step.',
                };
              }
              fulfillmentMode = 'browser_use_rehearsal';
            }
          } else if (opts.recHoldOnly) {
            fulfillmentMode = 'rec_api_hold';
          } else {
            shouldReleaseHolds = true;
            fulfillmentMode = 'rec_api_rehearsal';
          }
        } finally {
          if (shouldReleaseHolds && !payCommitted && heldItemIds.length > 0) {
            releasedHoldItems = await releaseHoldItems(client, heldItemIds);
          }
        }
      }

      const reservationId = `res_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const confirmationCode = `REC-${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`;
      const reservation: Reservation = {
        reservationId,
        confirmationCode,
        ownerSub: input.ownerSub,
        sessionId: input.sessionId,
        checkoutId: input.checkoutId,
        orderId: input.orderId,
        status: 'confirmed',
        fulfillmentMode,
        recOrderId,
        recOrderItemIds,
        recBookingId,
        recCheckoutUrl,
        browserUseRunId,
        releasedHoldItems,
        playerName: input.playerName,
        buyerEmail: input.buyerEmail,
        notes: input.notes,
        slots: Object.freeze([...input.slots]),
        addOns: Object.freeze([...input.addOns]),
        totalCents: input.totalCents,
        currency: 'USD',
        confirmedAt: nowFn().toISOString(),
        cancelledAt: null,
        cancelReason: null,
        reversalId: null,
        evidence: null,
      };

      if (
        fulfillmentMode === 'sandbox_local' ||
        fulfillmentMode === 'rec_api_hold' ||
        fulfillmentMode === 'rec_api_saved_card' ||
        fulfillmentMode === 'browser_use_commit'
      ) {
        for (const key of neededLocalKeys) {
          localBookedBlocks.set(key, reservationId);
        }
      }
      reservations.set(reservationId, reservation);
      byCheckout.set(input.checkoutId, reservationId);
      return {ok: true, reservation};
    },

    recordEvidence(checkoutId: string, evidence: ProofEvidence) {
      const id = byCheckout.get(checkoutId);
      if (!id) return;
      const current = reservations.get(id);
      if (!current) return;
      reservations.set(id, {...current, evidence});
    },

    getReservation: (reservationId) => reservations.get(reservationId) ?? null,

    getReservationByCheckout: (checkoutId) => {
      const id = byCheckout.get(checkoutId);
      return id ? (reservations.get(id) ?? null) : null;
    },

    listReservations: (ownerSub, status = 'confirmed') => {
      const out: Reservation[] = [];
      for (const r of reservations.values()) {
        if (r.ownerSub !== ownerSub) continue;
        if (status !== 'all' && r.status !== status) continue;
        out.push(r);
      }
      return out;
    },

    async listUpstreamBookings(): Promise<readonly RecBookingRow[]> {
      const authed = await getAuthedClient();
      const userId = authed?.recUserId ?? authed?.session.localId;
      if (!authed || !userId) return [];
      try {
        return await authed.client.listBookings(userId, {timeStatuses: ['future']});
      } catch (err) {
        if (err instanceof RecError) return [];
        throw err;
      }
    },

    async cancelUpstreamBooking(reservation: Reservation) {
      const authed = await getAuthedClient();
      if (!authed) return {ok: true as const};
      if (reservation.recBookingId) {
        try {
          await authed.client.cancelBookings([reservation.recBookingId]);
          return {ok: true as const};
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {ok: false as const, message: `Rec.us cancellation failed: ${msg}`};
        }
      }
      if (reservation.fulfillmentMode === 'rec_api_hold' && reservation.recOrderItemIds.length > 0) {
        await releaseHoldItems(authed.client, reservation.recOrderItemIds);
      }
      return {ok: true as const};
    },

    markReservationCancelled(reservationId: string, details: {readonly reversalId: string; readonly reason: string}) {
      const current = reservations.get(reservationId);
      if (!current) return null;
      if (current.status === 'cancelled') return current;
      for (const slot of current.slots) {
        for (const key of localSlotKeys(slot)) {
          if (localBookedBlocks.get(key) === reservationId) {
            localBookedBlocks.delete(key);
          }
        }
      }
      const updated: Reservation = {
        ...current,
        status: 'cancelled',
        cancelledAt: nowFn().toISOString(),
        cancelReason: details.reason,
        reversalId: details.reversalId,
      };
      reservations.set(reservationId, updated);
      return updated;
    },

    async manageSmsVerification(action: 'status' | 'send' | 'verify', code?: string): Promise<SmsVerificationResult> {
      const authed = await getAuthedClient();
      if (!authed) {
        return {
          ok: false,
          action,
          message: 'Rec.us authentication is not configured. Set REC_EMAIL, REC_PASSWORD, and REC_FIREBASE_API_KEY (or REC_ID_TOKEN).',
        };
      }
      if (action === 'status') {
        const members = await authed.client.getHouseholdMembers();
        const me =
          members.find((m) => String(m.firebaseUserId ?? '') === authed.session.localId) ??
          members[0] ??
          {};
        const verifiedRecently = isSmsVerifiedRecently(me, nowFn());
        return {
          ok: true,
          action,
          verifiedRecently,
          participantUserId: typeof me.id === 'string' ? me.id : null,
          message: verifiedRecently
            ? 'Rec.us mobile SMS verification is fresh.'
            : 'Rec.us mobile SMS verification is stale or absent; call verify_rec_sms with action="send" before holding a court.',
        };
      }
      if (action === 'send') {
        await authed.client.sendMobileTotp();
        return {
          ok: true,
          action,
          message: 'Sent a Rec.us SMS verification code to the account phone number. Submit it with action="verify" and code.',
        };
      }
      const cleanCode = code?.trim() ?? '';
      if (!cleanCode) {
        return {ok: false, action, message: 'Provide the SMS verification code in the "code" argument.'};
      }
      await authed.client.verifyMobileTotp(cleanCode);
      return {ok: true, action, verifiedRecently: true, message: 'Rec.us mobile SMS verification completed.'};
    },

    async getAccountStatus(): Promise<RecAccountStatus> {
      const authed = await getAuthedClient();
      if (!authed) {
        return {
          authenticated: false,
          sessionSource: 'none',
          recUserId: null,
          email: null,
          hasCardOnFile: false,
          savedPaymentMethods: [],
          smsVerifiedRecently: false,
          commitMode: Boolean(opts.recCommitBooking),
          signInUrl: REC_LOCATIONS_URL,
          addCardUrl: REC_PAYMENT_METHODS_URL,
          message:
            'No live Rec.us session found. Sign in on https://www.rec.us/locations via Chromium (REC_CDP_URL) or a persistent Browser Use profile (BROWSER_USE_PROFILE_ID), or set REC_EMAIL + REC_PASSWORD + REC_FIREBASE_API_KEY.',
        };
      }

      const {client, session, recUserId} = authed;
      let hasCard = false;
      let savedPaymentMethods: readonly RecSavedPaymentMethod[] = [];
      let smsVerified = false;
      if (recUserId) {
        try {
          hasCard = await client.hasCardOnFile(recUserId);
        } catch (err) {
          if (!(err instanceof RecError)) throw err;
        }
        try {
          savedPaymentMethods = await client.listPaymentMethods(recUserId);
          if (savedPaymentMethods.length > 0) hasCard = true;
        } catch (err) {
          if (!(err instanceof RecError)) throw err;
        }
      }
      try {
        const members = await client.getHouseholdMembers();
        const me =
          members.find((m) => String(m.firebaseUserId ?? '') === session.localId) ??
          members[0] ??
          {};
        smsVerified = isSmsVerifiedRecently(me, nowFn());
      } catch (err) {
        if (!(err instanceof RecError)) throw err;
      }

      return {
        authenticated: true,
        sessionSource,
        recUserId,
        email: session.email || cachedRecEmail || null,
        hasCardOnFile: hasCard,
        savedPaymentMethods,
        smsVerifiedRecently: smsVerified,
        commitMode: Boolean(opts.recCommitBooking),
        signInUrl: REC_LOCATIONS_URL,
        addCardUrl: REC_PAYMENT_METHODS_URL,
        message: hasCard
          ? 'Rec.us session active with a saved payment method on file.'
          : `Rec.us session active, but no saved card on file was found. Add a card directly in Rec.us at ${REC_PAYMENT_METHODS_URL}.`,
      };
    },
  };
}
