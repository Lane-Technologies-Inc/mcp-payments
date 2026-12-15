/**
 * @file Native HTTPS client and availability parser for the Rec.us (`https://api.rec.us`) public-courts JSON API.
 * Implements unauthenticated discovery, availability derivation, and live price quotes alongside Firebase-authenticated
 * holds, order reconciliation, SMS verification, bookings listing, and cancellations.
 */

const WEB_ORIGIN = 'https://www.rec.us';
const WEB_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
const IDENTITY_TOOLKIT_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword';
const SECURETOKEN_URL = 'https://securetoken.googleapis.com/v1/token';
const OK_STATUSES = new Set([200, 201, 202, 204]);
const SLOT_TAKEN_MARKERS = ['court already reserved', 'no longer available'];
const ADDRESS_COUNTRIES = new Set(['usa', 'us', 'united states']);
const GRID_MINUTES = 30;
const REFRESH_SKEW_MS = 120_000;

/** Default IANA timezone used when a location omits `timezone`. */
export const DEFAULT_REC_TIMEZONE = 'America/Los_Angeles';

/** Consumer court discovery and sign-in entry URL on Rec.us. */
export const REC_LOCATIONS_URL = 'https://www.rec.us/locations';

/** Rec.us account payment-methods UI URL where users add or manage a card on file via Stripe Elements. */
export const REC_PAYMENT_METHODS_URL = 'https://www.rec.us/app/profile/payment-methods';

/** Default Rec.us checkout page URL where held orders are finalized in a browser. */
export const REC_CHECKOUT_URL = 'https://www.rec.us/cart/checkout';

/** Metadata attached to typed Rec.us API errors. */
export type RecErrorOptions = {
  readonly status?: number;
  readonly typeCode?: string;
  readonly correlationId?: string;
  readonly cause?: unknown;
};

/** Base error raised for failed Rec.us API requests. */
export class RecError extends Error {
  readonly status: number;
  readonly typeCode: string;
  readonly correlationId: string;

  constructor(message: string, opts: RecErrorOptions = {}) {
    super(message, opts.cause !== undefined ? {cause: opts.cause} : undefined);
    this.name = 'RecError';
    this.status = opts.status ?? 0;
    this.typeCode = opts.typeCode ?? '';
    this.correlationId = opts.correlationId ?? '';
  }
}

/** Raised on 401/419 or `E_UNAUTHORIZED` when the Firebase ID token needs refresh. */
export class RecAuthExpired extends RecError {
  constructor(message: string, opts: RecErrorOptions = {}) {
    super(message, opts);
    this.name = 'RecAuthExpired';
  }
}

/** Raised on a JSON 403 returned by the Rec.us application. */
export class RecForbidden extends RecError {
  constructor(message: string, opts: RecErrorOptions = {}) {
    super(message, opts);
    this.name = 'RecForbidden';
  }
}

/** Raised on a non-JSON 403 returned by the edge load balancer. */
export class RecBlocked extends RecError {
  constructor(message: string, opts: RecErrorOptions = {}) {
    super(message, opts);
    this.name = 'RecBlocked';
  }
}

/** Raised on a JSON 404 envelope when the requested resource no longer exists. */
export class RecNotFound extends RecError {
  constructor(message: string, opts: RecErrorOptions = {}) {
    super(message, opts);
    this.name = 'RecNotFound';
  }
}

/** Raised when another player took the court slot before the hold landed. */
export class RecSlotTaken extends RecError {
  constructor(message: string, opts: RecErrorOptions = {}) {
    super(message, opts);
    this.name = 'RecSlotTaken';
  }
}

/** Structured business-rule obstruction returned by Rec.us mutations. */
export type RecObstruction = Readonly<Record<string, unknown>>;

/** Raised when Rec.us refuses a mutation with structured `obstructions[]`. */
export class RecObstructed extends RecError {
  readonly obstructions: readonly RecObstruction[];

  constructor(message: string, obstructions: readonly RecObstruction[], opts: RecErrorOptions = {}) {
    super(message, opts);
    this.name = 'RecObstructed';
    this.obstructions = obstructions;
  }

  /** Machine-readable obstruction codes reported by Rec.us. */
  get codes(): string[] {
    return this.obstructions
      .map((o) => String(o.code ?? '').trim())
      .filter((code) => code.length > 0);
  }
}

/** Raised on 429, 5xx, or network transport errors. Never retry commits on this error. */
export class RecUpstreamUnavailable extends RecError {
  constructor(message: string, opts: RecErrorOptions = {}) {
    super(message, opts);
    this.name = 'RecUpstreamUnavailable';
  }
}

/** Authenticated Firebase session for the Rec.us API. */
export type RecSession = {
  readonly idToken: string;
  readonly refreshToken: string;
  readonly localId: string;
  readonly email: string;
  readonly expiresAtMs: number;
  readonly firebaseApiKey?: string;
};

/** Live price quote returned by `GET /v1/price`. */
export type RecPriceQuote = {
  readonly priceCents: number;
  readonly currency: string;
  readonly discountedPriceCents: number | null;
  readonly discountGroupName: string | null;
  readonly payableCents: number;
  readonly purchasable: boolean;
};

/** Pending hold returned by `POST /v1/reservations`. */
export type RecHold = {
  readonly orderId?: string | null;
  readonly orderItemIds: readonly string[];
  readonly raw: Record<string, unknown>;
};

/** Payment handoff and settlement metadata returned by `POST /v1/orders/{orderId}/pay`. */
export type RecPaymentHandoff = {
  readonly clientSecret: string;
  readonly paymentIntentId: string;
  readonly orderId: string;
  readonly amountCents: number;
  readonly transactionEventId: string | null;
  readonly transactionEventStatus: string | null;
  readonly succeeded: boolean;
  readonly requiresAction: boolean;
  readonly raw: Record<string, unknown>;
};

/** Signed-in Rec.us account profile returned by `GET /v1/users/me`. */
export type RecUserProfile = {
  readonly id: string;
  readonly firebaseUserId: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
};

/** Masked saved payment method metadata returned by `GET /v1/users/{userId}/payment-methods`. Never contains a PAN or CVC. */
export type RecSavedPaymentMethod = {
  readonly id: string;
  readonly type: string;
  readonly brand: string | null;
  readonly last4: string | null;
  readonly expMonth: number | null;
  readonly expYear: number | null;
  readonly isDefault: boolean;
  readonly referenceId: string | null;
};

/** Available sign-in methods for an email returned by `POST /v1/users/sign-in-methods`. */
export type RecSignInMethods = {
  readonly methods: readonly string[];
  readonly hasPassword: boolean;
  readonly hasEmailLink: boolean;
  readonly hasGoogle: boolean;
  readonly raw: Record<string, unknown>;
};

/** Fixed slot definition parsed from `court.config.bookingPolicies`. */
export type FixedSlotRule = {
  readonly isoWeekday: number;
  readonly startTime: string;
  readonly durationMinutes: number;
};

/** Booking rules for one court inside a Rec.us location. */
export type RecCourtRule = {
  readonly courtId: string | null;
  readonly courtNumber: string;
  readonly reservable: boolean;
  readonly advanceDays: number | null;
  readonly releaseHour: number | null;
  readonly releaseMinute: number;
  readonly allowedDurations: readonly number[];
  readonly fixedSlots: readonly FixedSlotRule[];
  readonly courtSportIds: readonly {readonly sportId: string; readonly courtSportId: string; readonly sportName: string | null}[];
};

/** Per-location booking rules extracted from `GET /v1/locations/{locationId}`. */
export type RecLocationRules = {
  readonly locationId: string;
  readonly venueName: string;
  readonly address: string;
  readonly city: string;
  readonly imageUrl: string;
  readonly hoursOfOperation: string;
  readonly tzName: string;
  readonly opens: string | null;
  readonly closes: string | null;
  readonly courts: readonly RecCourtRule[];
};

/** One bookable court slot derived from live Rec.us availability or schedule data. */
export type RecBookableSlot = {
  readonly locationId: string;
  readonly venueName: string;
  readonly courtId: string | null;
  readonly courtSportId: string | null;
  readonly courtNumber: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly durationMinutes: number;
  readonly sportId: string | null;
  readonly sportName: string | null;
  readonly priceCents: number | null;
  readonly currency: string;
};

/** Normalized booking row extracted from `GET /v1/users/{userId}/bookings`. */
export type RecBookingRow = {
  readonly bookingRef: string;
  readonly venueName: string;
  readonly courtNumber: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly status: string;
};

/** Summary of a Rec.us park returned by `search_courts`. */
export type RecVenueSummary = {
  readonly locationId: string;
  readonly venueName: string;
  readonly city: string;
  readonly address: string;
  readonly hoursOfOperation: string;
  readonly timezone: string;
  readonly imageUrl: string;
  readonly reservableCourtsCount: number;
  readonly walkUpCourts: readonly string[];
  readonly sports: readonly string[];
  readonly publishedDates: readonly string[];
};

/** Constructor options for `RecApiClient`. */
export type RecApiClientOptions = {
  readonly apiBase?: string | URL;
  readonly session?: RecSession | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
};

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_RE = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*$/;
const SQL_TS_RE = /^\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?\s*$/;
const HOURS_RE = /(\d{1,2}(?::\d{2})?\s*[ap]\.?m)\s*(?:to|-|–)\s*(\d{1,2}(?::\d{2})?\s*[ap]\.?m)/i;
const CLOCK_AMPM_RE = /(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates a `YYYY-MM-DD` calendar date and returns its UTC year, month, day, and ISO weekday (`1`=Mon..`7`=Sun). */
export function parseIsoDate(date: string): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly isoWeekday: number;
} | null {
  const m = ISO_DATE_RE.exec(date);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
    return null;
  }
  const utcDay = d.getUTCDay();
  return {year, month, day, isoWeekday: utcDay === 0 ? 7 : utcDay};
}

/** Converts `HH:MM` or `HH:MM:SS` to minutes past midnight, or `null` when invalid. */
export function toMinutes(hhmm: string): number | null {
  const m = HHMM_RE.exec(hhmm);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

/** Converts minutes past midnight into `HH:MM` (`1440` renders as `24:00`). */
export function fromMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseClockAmPm(text: string): {readonly hour: number; readonly minute: number} | null {
  const m = CLOCK_AMPM_RE.exec(text);
  if (!m) return null;
  let hour = Number(m[1]) % 12;
  if (m[3]!.toLowerCase() === 'p') hour += 12;
  return {hour, minute: Number(m[2] ?? '0')};
}

function parseClock24(raw: unknown): {readonly hour: number; readonly minute: number} | null {
  if (typeof raw !== 'string') return null;
  const m = HHMM_RE.exec(raw);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return {hour, minute};
}

function normalizeCourtLabel(label: string): string {
  const trimmed = label.trim().toLowerCase();
  const digits = /\d+/.exec(trimmed)?.[0];
  return digits ?? trimmed;
}

function parseSqlTimestamp(raw: unknown): {readonly day: string; readonly minutes: number} | null {
  if (typeof raw !== 'string') return null;
  const m = SQL_TS_RE.exec(raw);
  if (!m) return null;
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return {day: m[1]!, minutes: hour * 60 + minute};
}

function intOrNull(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

/**
 * Formats a local wall-clock timestamp `"YYYY-MM-DD HH:MM:SS"` for `GET /v1/price`.
 * Rolls `24:00` onto the following calendar day at `00:00:00`.
 */
export function sqlLocalTimestamp(date: string, hhmm: string): string {
  const parsed = parseIsoDate(date);
  let minutes = hhmm === '24:00' ? 24 * 60 : toMinutes(hhmm);
  if (minutes === null) return `${date} 00:00:00`;
  let day = date;
  if (minutes >= 24 * 60 && parsed) {
    minutes -= 24 * 60;
    const next = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + 1));
    day = next.toISOString().slice(0, 10);
  }
  return `${day} ${fromMinutes(minutes)}:00`;
}

/**
 * Bracket-notation query serializer (`pg[num]=1&include[]=sites`). Used by Rec.us endpoints such as
 * `/v1/locations`, `/v1/orders/current`, `/v1/users/{id}/bookings`, and `/v1/reservations`.
 */
export function serializeBrackets(params: Readonly<Record<string, unknown>>): string {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) out.append(`${key}[]`, String(item));
      }
    } else if (isRecord(value)) {
      for (const [subKey, subVal] of Object.entries(value)) {
        if (subVal !== undefined && subVal !== null) out.append(`${key}[${subKey}]`, String(subVal));
      }
    } else if (typeof value === 'boolean') {
      out.append(key, value ? 'true' : 'false');
    } else {
      out.append(key, String(value));
    }
  }
  return out.toString();
}

/**
 * JSON-object query serializer (`key[]=v` for arrays, JSON string for nested objects). Required by Rec.us
 * `/v1/locations/availability`, `/v1/locations/{id}`, and `/v1/orders/{id}/pay`.
 */
export function serializeJsonObjects(params: Readonly<Record<string, unknown>>): string {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) out.append(`${key}[]`, String(item));
      }
    } else if (isRecord(value)) {
      out.append(key, JSON.stringify(value));
    } else if (typeof value === 'boolean') {
      out.append(key, value ? 'true' : 'false');
    } else {
      out.append(key, String(value));
    }
  }
  return out.toString();
}

/** Extracts the inner `location` object from a Rec.us location or availability entry. */
export function locationOf(entry: unknown): Record<string, unknown> {
  if (!isRecord(entry)) return {};
  return isRecord(entry.location) ? entry.location : entry;
}

/** Reads the formatted street address from a Rec.us location object. */
export function locationAddress(loc: Readonly<Record<string, unknown>>): string {
  const formatted = loc.formattedAddress;
  if (typeof formatted === 'string' && formatted.trim()) return formatted.trim();
  const address = loc.address;
  return typeof address === 'string' ? address.trim() : '';
}

/** Derives the city component from a Rec.us location's formatted address. */
export function locationCity(loc: Readonly<Record<string, unknown>>): string {
  const parts = locationAddress(loc)
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  while (parts.length > 0 && ADDRESS_COUNTRIES.has(parts[parts.length - 1]!.toLowerCase())) {
    parts.pop();
  }
  return parts.length >= 2 ? parts[parts.length - 2]! : '';
}

/** Reads the primary HTTPS image URL from a Rec.us location object. */
export function locationImage(loc: Readonly<Record<string, unknown>>): string {
  for (const key of ['image', 'imageUrl', 'heroImage']) {
    const v = loc[key];
    if (typeof v === 'string' && v.startsWith('http')) return v;
  }
  const images = loc.images;
  if (isRecord(images)) {
    for (const key of ['detail', 'mainGallery', 'thumbnail', 'map']) {
      const gallery = images[key];
      if (typeof gallery === 'string' && gallery.startsWith('http')) return gallery;
      const items = isRecord(gallery) ? [gallery] : Array.isArray(gallery) ? gallery : [];
      for (const item of items) {
        if (typeof item === 'string' && item.startsWith('http')) return item;
        if (isRecord(item)) {
          for (const k of ['url', 'src']) {
            const url = item[k];
            if (typeof url === 'string' && url.startsWith('http')) return url;
          }
        }
      }
    }
  }
  return '';
}

function localClockInZone(now: Date, tzName: string): {
  readonly isoDate: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
} {
  let zone = tzName || DEFAULT_REC_TIMEZONE;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch (err) {
    zone = DEFAULT_REC_TIMEZONE;
    void err;
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  }
  const parts = fmt.formatToParts(now);
  const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const year = pick('year');
  const month = pick('month');
  const day = pick('day');
  const hour = pick('hour') % 24;
  const minute = pick('minute');
  const isoDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {isoDate, year, month, day, hour, minute};
}

function dayDiff(fromIso: string, toIso: string): number | null {
  const a = parseIsoDate(fromIso);
  const b = parseIsoDate(toIso);
  if (!a || !b) return null;
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / 86_400_000);
}

/** True when `targetDate` lies inside the court's advance-booking window as of `now` in `tzName`. */
export function isWindowOpen(rule: RecCourtRule, targetDate: string, now: Date, tzName: string): boolean {
  const local = localClockInZone(now, tzName);
  const diff = dayDiff(local.isoDate, targetDate);
  if (diff === null || diff < 0) return false;
  if (rule.advanceDays === null) return true;
  if (diff > rule.advanceDays) return false;
  if (diff === rule.advanceDays && rule.releaseHour !== null) {
    const nowMin = local.hour * 60 + local.minute;
    const relMin = rule.releaseHour * 60 + rule.releaseMinute;
    return nowMin >= relMin;
  }
  return true;
}

function extractFixedSlots(court: Readonly<Record<string, unknown>>): readonly FixedSlotRule[] {
  const config = isRecord(court.config) ? court.config : null;
  const policies = config && Array.isArray(config.bookingPolicies) ? config.bookingPolicies : [];
  const seen = new Set<string>();
  const out: FixedSlotRule[] = [];
  for (const policy of policies) {
    if (!isRecord(policy) || !policy.isActive || policy.type !== 'fixed-slots') continue;
    const slots = Array.isArray(policy.slots) ? policy.slots : [];
    for (const slot of slots) {
      if (!isRecord(slot)) continue;
      const weekday = intOrNull(slot.dayOfWeek);
      const start = parseClock24(slot.startTimeLocal);
      const end = parseClock24(slot.endTimeLocal);
      if (weekday === null || !start || !end) continue;
      const startMin = start.hour * 60 + start.minute;
      const durationMinutes = end.hour * 60 + end.minute - startMin;
      if (durationMinutes <= 0) continue;
      const startTime = fromMinutes(startMin);
      const key = `${weekday}:${startTime}:${durationMinutes}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({isoWeekday: weekday, startTime, durationMinutes});
      }
    }
  }
  return out;
}

/** Extracts structured per-court rules from a Rec.us location detail or availability entry. */
export function extractLocationRules(
  payload: unknown,
  sportNames: ReadonlyMap<string, string> = new Map(),
): RecLocationRules {
  const loc = locationOf(payload);
  const locAdvance = intOrNull(loc.defaultReservationWindow);
  const locRelease = parseClock24(loc.reservationReleaseTimeLocal);
  const hoursRaw = typeof loc.hoursOfOperation === 'string' ? loc.hoursOfOperation : '';
  const hoursMatch = HOURS_RE.exec(hoursRaw);
  const openHm = hoursMatch ? parseClockAmPm(hoursMatch[1]!) : null;
  const closeHm = hoursMatch ? parseClockAmPm(hoursMatch[2]!) : null;
  const opens = openHm ? fromMinutes(openHm.hour * 60 + openHm.minute) : null;
  const closes = closeHm ? fromMinutes(closeHm.hour * 60 + closeHm.minute) : null;

  const courtsRaw = Array.isArray(loc.courts) ? loc.courts : [];
  const courts: RecCourtRule[] = [];
  for (const court of courtsRaw) {
    if (!isRecord(court)) continue;
    const allowedObj = isRecord(court.allowedReservationDurations) ? court.allowedReservationDurations : null;
    const minutesRaw = allowedObj && Array.isArray(allowedObj.minutes) ? allowedObj.minutes : [];
    const allowedDurations = [...new Set(minutesRaw.map(intOrNull).filter((m): m is number => m !== null && m > 0))].sort(
      (a, b) => a - b,
    );
    const fixedSlots = extractFixedSlots(court);
    const activitiesRaw = Array.isArray(court.siteActivities) ? court.siteActivities : [];
    const sportsRaw = Array.isArray(court.sports) ? court.sports : [];
    const courtSportIds: {readonly sportId: string; readonly courtSportId: string; readonly sportName: string | null}[] =
      [];
    for (const entry of activitiesRaw) {
      if (!isRecord(entry)) continue;
      const siteActivityId = typeof entry.id === 'string' ? entry.id.trim() : '';
      const activityId =
        typeof entry.activityId === 'string' && entry.activityId.trim()
          ? entry.activityId.trim()
          : typeof entry.globalActivityId === 'string' && entry.globalActivityId.trim()
            ? entry.globalActivityId.trim()
            : siteActivityId;
      if (!siteActivityId) continue;
      const inlineName =
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : typeof entry.globalActivityName === 'string' && entry.globalActivityName.trim()
            ? entry.globalActivityName.trim()
            : null;
      courtSportIds.push({
        sportId: activityId,
        courtSportId: siteActivityId,
        sportName: inlineName ?? sportNames.get(activityId) ?? null,
      });
    }
    if (courtSportIds.length === 0) {
      for (const entry of sportsRaw) {
        if (!isRecord(entry)) continue;
        const courtSportId = typeof entry.id === 'string' ? entry.id.trim() : '';
        const sportId = typeof entry.sportId === 'string' ? entry.sportId.trim() : '';
        if (!courtSportId || !sportId) continue;
        const inlineName = typeof entry.sportName === 'string' && entry.sportName.trim() ? entry.sportName.trim() : null;
        courtSportIds.push({
          sportId,
          courtSportId,
          sportName: inlineName ?? sportNames.get(sportId) ?? null,
        });
      }
    }
    const courtRelease = parseClock24(court.reservationReleaseTimeLocal) ?? locRelease;
    const courtAdvance = intOrNull(court.defaultReservationWindowDays) ?? locAdvance;
    const instant = Boolean(court.isInstantBookable);
    const rawSlots = Array.isArray(court.slots) ? court.slots : [];
    const slotTypes = new Set(
      rawSlots
        .filter(isRecord)
        .map((s) => String(s.type ?? '').toUpperCase())
        .filter((t) => t.length > 0),
    );
    const isPublic = slotTypes.size === 0 || slotTypes.has('PRIVATE');
    const reservable = instant && isPublic && (allowedDurations.length > 0 || fixedSlots.length > 0);
    courts.push({
      courtId: typeof court.id === 'string' && court.id.trim() ? court.id.trim() : null,
      courtNumber: String(court.courtNumber ?? '').trim(),
      reservable,
      advanceDays: courtAdvance,
      releaseHour: courtRelease ? courtRelease.hour : null,
      releaseMinute: courtRelease ? courtRelease.minute : 0,
      allowedDurations,
      fixedSlots,
      courtSportIds,
    });
  }

  return {
    locationId: String(loc.id ?? '').trim(),
    venueName: String(loc.name ?? '').trim(),
    address: locationAddress(loc),
    city: locationCity(loc),
    imageUrl: locationImage(loc),
    hoursOfOperation: hoursRaw,
    tzName: typeof loc.timezone === 'string' && loc.timezone.trim() ? loc.timezone.trim() : DEFAULT_REC_TIMEZONE,
    opens,
    closes,
    courts,
  };
}

function durationsAtStart(rule: RecCourtRule, isoWeekday: number, startTime: string): readonly number[] {
  if (rule.fixedSlots.length > 0) {
    const matched = rule.fixedSlots
      .filter((s) => s.isoWeekday === isoWeekday && s.startTime === startTime)
      .map((s) => s.durationMinutes);
    return [...new Set(matched)].sort((a, b) => a - b);
  }
  return rule.allowedDurations;
}

/** Lists every `YYYY-MM-DD` date present in `courts[].availableSlots` of a location payload. */
export function publishedDaysOf(entry: unknown): readonly string[] {
  const loc = locationOf(entry);
  const courts = Array.isArray(loc.courts) ? loc.courts : [];
  const days = new Set<string>();
  for (const court of courts) {
    if (!isRecord(court) || !Array.isArray(court.availableSlots)) continue;
    for (const raw of court.availableSlots) {
      const parsed = parseSqlTimestamp(raw);
      if (parsed) days.add(parsed.day);
    }
  }
  return [...days].sort();
}

/**
 * Derives bookable slots for one location on `date` from `courts[].availableSlots`.
 * Every 30-minute block covered by `[start, start + duration)` must be present in `availableSlots`.
 */
export function deriveBookableSlots(
  entry: unknown,
  date: string,
  rules: RecLocationRules,
  opts: {
    readonly now: Date;
    readonly sport?: string;
    readonly courtId?: string;
    readonly minLeadMinutes?: number;
    readonly sportNames?: ReadonlyMap<string, string>;
  },
): {readonly slots: readonly RecBookableSlot[]; readonly sportFilterApplied: boolean} {
  const parsedDate = parseIsoDate(date);
  if (!parsedDate) return {slots: [], sportFilterApplied: true};
  const loc = locationOf(entry);
  const courts = Array.isArray(loc.courts) ? loc.courts : [];
  const localNow = localClockInZone(opts.now, rules.tzName);
  const minLead = Math.max(0, opts.minLeadMinutes ?? 30);
  const cutoff = localNow.isoDate === date ? localNow.hour * 60 + localNow.minute + minLead : -1;
  const wantSport = opts.sport?.trim().toLowerCase() || null;

  const collect = (filterSport: string | null): RecBookableSlot[] => {
    const out: RecBookableSlot[] = [];
    for (const court of courts) {
      if (!isRecord(court)) continue;
      const courtId = typeof court.id === 'string' && court.id.trim() ? court.id.trim() : null;
      const label = String(court.courtNumber ?? '').trim();
      const rule =
        rules.courts.find((r) => (courtId && r.courtId === courtId) || normalizeCourtLabel(r.courtNumber) === normalizeCourtLabel(label)) ??
        null;
      if (!rule || !rule.reservable) continue;
      if (opts.courtId && rule.courtId !== opts.courtId) continue;
      if (!isWindowOpen(rule, date, opts.now, rules.tzName)) continue;

      const rawSlotTypes = Array.isArray(court.slots) ? court.slots : [];
      const slotTypes = new Set(
        rawSlotTypes
          .filter(isRecord)
          .map((s) => String(s.type ?? '').toUpperCase())
          .filter((t) => t.length > 0),
      );
      if (slotTypes.size > 0 && !slotTypes.has('PRIVATE')) continue;

      const courtSports = rule.courtSportIds.map((cs) => ({
        sportId: cs.sportId,
        courtSportId: cs.courtSportId,
        sportName: cs.sportName ?? opts.sportNames?.get(cs.sportId) ?? null,
      }));
      const matchedSport = filterSport
        ? courtSports.find((s) => s.sportName?.toLowerCase() === filterSport)
        : courtSports[0];
      if (filterSport && !matchedSport) continue;

      const rawAvail = Array.isArray(court.availableSlots) ? court.availableSlots : [];
      const dayMinutes = new Set<number>();
      for (const item of rawAvail) {
        const ts = parseSqlTimestamp(item);
        if (ts && ts.day === date) dayMinutes.add(ts.minutes);
      }
      const sortedStarts = [...dayMinutes].sort((a, b) => a - b);

      for (const startMin of sortedStarts) {
        if (startMin <= cutoff) continue;
        const startTime = fromMinutes(startMin);
        for (const durationMinutes of durationsAtStart(rule, parsedDate.isoWeekday, startTime)) {
          if (durationMinutes <= 0 || durationMinutes % GRID_MINUTES !== 0) continue;
          const steps = durationMinutes / GRID_MINUTES;
          let contiguous = true;
          for (let k = 0; k < steps; k++) {
            if (!dayMinutes.has(startMin + k * GRID_MINUTES)) {
              contiguous = false;
              break;
            }
          }
          if (!contiguous) continue;
          out.push({
            locationId: rules.locationId,
            venueName: rules.venueName,
            courtId: rule.courtId,
            courtSportId: matchedSport?.courtSportId ?? (courtSports.length === 1 ? courtSports[0]!.courtSportId : null),
            courtNumber: rule.courtNumber || label,
            date,
            startTime,
            endTime: fromMinutes(startMin + durationMinutes),
            durationMinutes,
            sportId: matchedSport?.sportId ?? courtSports[0]?.sportId ?? null,
            sportName: matchedSport?.sportName ?? courtSports[0]?.sportName ?? null,
            priceCents: null,
            currency: 'USD',
          });
        }
      }
    }
    out.sort(
      (a, b) =>
        a.startTime.localeCompare(b.startTime) ||
        normalizeCourtLabel(a.courtNumber).localeCompare(normalizeCourtLabel(b.courtNumber)) ||
        a.durationMinutes - b.durationMinutes,
    );
    return out;
  };

  const filtered = collect(wantSport);
  if (wantSport && filtered.length === 0) {
    const anyNamedSport = rules.courts.some((c) => c.courtSportIds.some((s) => Boolean(s.sportName)));
    if (!anyNamedSport) {
      const unfiltered = collect(null);
      if (unfiltered.length > 0) return {slots: unfiltered, sportFilterApplied: false};
    }
  }
  return {slots: filtered, sportFilterApplied: true};
}

/** Fallback slot derivation from `GET /v1/locations/{id}/schedule?startDate=YYYY-MM-DD`. */
export function deriveSlotsFromSchedule(
  schedulePayload: unknown,
  date: string,
  rules: RecLocationRules,
  opts: {readonly now: Date; readonly sport?: string; readonly courtId?: string; readonly minLeadMinutes?: number},
): readonly RecBookableSlot[] {
  if (!isRecord(schedulePayload) || !isRecord(schedulePayload.dates)) return [];
  const compact = date.replace(/-/g, '');
  const entries = schedulePayload.dates[compact];
  if (!Array.isArray(entries)) return [];
  const localNow = localClockInZone(opts.now, rules.tzName);
  const cutoff = localNow.isoDate === date ? localNow.hour * 60 + localNow.minute + Math.max(0, opts.minLeadMinutes ?? 30) : -1;
  const wantSport = opts.sport?.trim().toLowerCase() || null;

  const out: RecBookableSlot[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || !isRecord(entry.schedule)) continue;
    const label = String(entry.courtNumber ?? '').trim();
    const rule = rules.courts.find((r) => normalizeCourtLabel(r.courtNumber) === normalizeCourtLabel(label)) ?? null;
    if (!rule || !rule.reservable || !rule.courtId) continue;
    if (opts.courtId && rule.courtId !== opts.courtId) continue;
    if (!isWindowOpen(rule, date, opts.now, rules.tzName)) continue;

    const entrySports = Array.isArray(entry.sports) ? entry.sports.filter(isRecord) : [];
    const fallbackSportName = typeof entrySports[0]?.name === 'string' ? entrySports[0]!.name : null;
    const matchedSport = wantSport
      ? rule.courtSportIds.find((s) => (s.sportName ?? fallbackSportName)?.toLowerCase() === wantSport)
      : rule.courtSportIds[0];
    if (wantSport && !matchedSport) continue;

    for (const [blockKey, slotMeta] of Object.entries(entry.schedule)) {
      if (!isRecord(slotMeta) || String(slotMeta.referenceType ?? '').toUpperCase() !== 'RESERVABLE') continue;
      const parts = blockKey.split(',').map((p) => p.trim());
      if (parts.length !== 2) continue;
      const startMin = toMinutes(parts[0]!);
      const endMin = parts[1] === '24:00' ? 24 * 60 : toMinutes(parts[1]!);
      if (startMin === null || endMin === null || endMin <= startMin || startMin <= cutoff) continue;
      out.push({
        locationId: rules.locationId,
        venueName: rules.venueName,
        courtId: rule.courtId,
        courtSportId: matchedSport?.courtSportId ?? (rule.courtSportIds.length === 1 ? rule.courtSportIds[0]!.courtSportId : null),
        courtNumber: rule.courtNumber || label,
        date,
        startTime: fromMinutes(startMin),
        endTime: fromMinutes(endMin),
        durationMinutes: endMin - startMin,
        sportId: matchedSport?.sportId ?? rule.courtSportIds[0]?.sportId ?? null,
        sportName: matchedSport?.sportName ?? fallbackSportName ?? null,
        priceCents: null,
        currency: 'USD',
      });
    }
  }
  out.sort(
    (a, b) =>
      a.startTime.localeCompare(b.startTime) ||
      normalizeCourtLabel(a.courtNumber).localeCompare(normalizeCourtLabel(b.courtNumber)),
  );
  return out;
}

/** True when `session` is expired or within `skewMs` of expiry. */
export function isRecSessionExpired(session: RecSession, nowMs: number = Date.now(), skewMs: number = REFRESH_SKEW_MS): boolean {
  return nowMs >= session.expiresAtMs - skewMs;
}

/** True when a household member's SMS verification timestamp is within `maxAgeMinutes` of `now`. */
export function isSmsVerifiedRecently(
  member: Readonly<Record<string, unknown>>,
  now: Date = new Date(),
  maxAgeMinutes: number = 10,
): boolean {
  const raw = typeof member.lastMobileSmsVerifiedAt === 'string' ? member.lastMobileSmsVerifiedAt.trim() : '';
  if (!raw) return false;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return false;
  return parsed > now.getTime() - maxAgeMinutes * 60_000;
}

/** Normalizes a raw Rec.us booking record into consistent columns. */
export function normalizeBookingRow(raw: Readonly<Record<string, unknown>>): RecBookingRow {
  const pick = (...paths: string[]): string => {
    for (const path of paths) {
      let cur: unknown = raw;
      for (const seg of path.split('.')) {
        cur = isRecord(cur) ? cur[seg] : undefined;
      }
      if (typeof cur === 'string' && cur.trim()) return cur.trim();
      if (typeof cur === 'number') return String(cur);
    }
    return '';
  };
  const startRaw = pick('startDateTime', 'startTime', 'start');
  const endRaw = pick('endDateTime', 'endTime', 'end');
  const date = startRaw ? startRaw.replace('T', ' ').split(' ')[0] ?? '' : pick('date');
  const clock = (v: string): string => {
    const clean = v.replace('T', ' ');
    return clean.includes(' ') ? clean.split(' ')[1]!.slice(0, 5) : clean.slice(0, 5);
  };
  return {
    bookingRef: pick('id', 'bookingId', 'booking_id'),
    venueName: pick('location.name', 'locationName', 'venueName', 'venue_name'),
    courtNumber: pick('courtSport.court.name', 'court.name', 'courtName', 'court_number'),
    date,
    startTime: startRaw ? clock(startRaw) : '',
    endTime: endRaw ? clock(endRaw) : '',
    status: pick('status', 'state'),
  };
}

function authHeaders(): Record<string, string> {
  return {
    origin: WEB_ORIGIN,
    referer: `${WEB_ORIGIN}/`,
    'content-type': 'application/json',
  };
}

function expiresAtFromSeconds(raw: unknown, nowMs: number): number {
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return nowMs + seconds * 1000;
  return nowMs + 3_600_000;
}

/**
 * Exchanges a Rec.us account email and password for a Firebase `RecSession` via Google Identity Toolkit.
 * Never logs or exposes credentials in errors.
 */
export async function exchangeRecPassword(opts: {
  readonly email: string;
  readonly password: string;
  readonly firebaseApiKey: string;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}): Promise<RecSession> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  let res: Response;
  try {
    res = await fetchFn(`${IDENTITY_TOOLKIT_URL}?key=${encodeURIComponent(opts.firebaseApiKey)}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        email: opts.email,
        password: opts.password,
        returnSecureToken: true,
      }),
    });
  } catch (cause) {
    throw new RecUpstreamUnavailable('Rec.us auth exchange transport failure', {cause});
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch (cause) {
    throw new RecError(`Rec.us auth exchange returned non-JSON (${res.status})`, {status: res.status, cause});
  }

  if (!res.ok) {
    const errObj = isRecord(body) && isRecord(body.error) ? body.error : null;
    const code = typeof errObj?.message === 'string' ? errObj.message.slice(0, 120) : `HTTP ${res.status}`;
    throw new RecAuthExpired(`Rec.us sign-in rejected: ${code}`, {status: res.status, typeCode: code});
  }

  if (!isRecord(body)) {
    throw new RecError('Rec.us auth exchange returned a non-object response', {status: res.status});
  }
  if (body.mfaPendingCredential) {
    throw new RecAuthExpired('Rec.us account requires multi-factor authentication', {
      status: res.status,
      typeCode: 'MFA_REQUIRED',
    });
  }
  const idToken = typeof body.idToken === 'string' ? body.idToken : '';
  if (!idToken) {
    throw new RecError('Rec.us auth exchange response omitted idToken', {status: res.status});
  }
  return {
    idToken,
    refreshToken: typeof body.refreshToken === 'string' ? body.refreshToken : '',
    localId: typeof body.localId === 'string' ? body.localId : '',
    email: typeof body.email === 'string' ? body.email : opts.email,
    expiresAtMs: expiresAtFromSeconds(body.expiresIn, nowMs),
    firebaseApiKey: opts.firebaseApiKey,
  };
}

/** Exchanges a `RecSession` refresh token for a fresh Firebase ID token. */
export async function refreshRecSession(opts: {
  readonly session: RecSession;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}): Promise<RecSession> {
  if (!opts.session.refreshToken || !opts.session.firebaseApiKey) {
    throw new RecAuthExpired('Rec.us session cannot be refreshed without refreshToken and firebaseApiKey');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  let res: Response;
  try {
    res = await fetchFn(`${SECURETOKEN_URL}?key=${encodeURIComponent(opts.session.firebaseApiKey)}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: opts.session.refreshToken,
      }),
    });
  } catch (cause) {
    throw new RecUpstreamUnavailable('Rec.us token refresh transport failure', {cause});
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch (cause) {
    throw new RecError(`Rec.us token refresh returned non-JSON (${res.status})`, {status: res.status, cause});
  }

  if (!res.ok || !isRecord(body)) {
    throw new RecAuthExpired(`Rec.us token refresh rejected (${res.status})`, {status: res.status});
  }
  const idToken = typeof body.id_token === 'string' ? body.id_token : '';
  if (!idToken) {
    throw new RecAuthExpired('Rec.us token refresh omitted id_token', {status: res.status});
  }
  return {
    idToken,
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : opts.session.refreshToken,
    localId: typeof body.user_id === 'string' && body.user_id ? body.user_id : opts.session.localId,
    email: opts.session.email,
    expiresAtMs: expiresAtFromSeconds(body.expires_in, nowMs),
    firebaseApiKey: opts.session.firebaseApiKey,
  };
}

function asRecordList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body.filter(isRecord);
  if (isRecord(body)) {
    for (const key of ['data', 'results']) {
      const inner = body[key];
      if (Array.isArray(inner)) return inner.filter(isRecord);
    }
  }
  return [];
}

function extractStripeHandoff(raw: unknown): {readonly clientSecret: string; readonly paymentIntentId: string} {
  if (!isRecord(raw)) return {clientSecret: '', paymentIntentId: ''};
  const candidates: Record<string, unknown>[] = [];
  if (isRecord(raw.gatewayData)) candidates.push(raw.gatewayData);
  if (isRecord(raw.included) && Array.isArray(raw.included.payments)) {
    for (const payment of raw.included.payments) {
      if (isRecord(payment) && isRecord(payment.gatewayData)) candidates.push(payment.gatewayData);
    }
  }
  if (isRecord(raw.data) && isRecord(raw.data.gatewayData)) candidates.push(raw.data.gatewayData);
  for (const candidate of candidates) {
    const clientSecret = typeof candidate.clientSecret === 'string' ? candidate.clientSecret : '';
    if (clientSecret) {
      return {
        clientSecret,
        paymentIntentId: typeof candidate.paymentIntentId === 'string' ? candidate.paymentIntentId : '',
      };
    }
  }
  return {clientSecret: '', paymentIntentId: ''};
}

/** Native async client for the Rec.us (`https://api.rec.us`) public-courts JSON API. */
export class RecApiClient {
  private readonly apiBase: string;
  private readonly session: RecSession | null;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => Date;
  private sportsCache: Map<string, string> | null = null;

  constructor(opts: RecApiClientOptions = {}) {
    const base = opts.apiBase ? String(opts.apiBase) : 'https://api.rec.us';
    this.apiBase = base.replace(/\/+$/, '');
    this.session = opts.session ?? null;
    this.fetchFn = opts.fetchImpl ?? fetch;
    this.nowFn = opts.now ?? (() => new Date());
  }

  /** Returns a lightweight copy bound to a refreshed or different Firebase session. */
  withSession(session: RecSession | null): RecApiClient {
    const next = new RecApiClient({
      apiBase: this.apiBase,
      session,
      fetchImpl: this.fetchFn,
      now: this.nowFn,
    });
    next.sportsCache = this.sportsCache;
    return next;
  }

  /** Returns the current clock used for availability and expiry calculations. */
  now(): Date {
    return this.nowFn();
  }

  private headers(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'accept-language': 'en-US,en;q=0.9',
      origin: WEB_ORIGIN,
      referer: `${WEB_ORIGIN}/`,
      'user-agent': WEB_USER_AGENT,
      'sec-fetch-site': 'same-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
    };
    if (hasBody) headers['content-type'] = 'application/json';
    if (this.session?.idToken) headers.authorization = `Bearer ${this.session.idToken}`;
    return headers;
  }

  private async send(
    method: string,
    path: string,
    opts: {readonly query?: string; readonly jsonBody?: unknown; readonly expectJson?: boolean} = {},
  ): Promise<unknown> {
    const cleanPath = path.replace(/^\/+/, '');
    const url = `${this.apiBase}/${cleanPath}${opts.query ? `?${opts.query}` : ''}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: this.headers(opts.jsonBody !== undefined),
        ...(opts.jsonBody !== undefined ? {body: JSON.stringify(opts.jsonBody)} : {}),
      });
    } catch (cause) {
      throw new RecUpstreamUnavailable(`Rec.us transport failure on ${path}`, {cause});
    }

    const rawText = await res.text();
    let parsed: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch (cause) {
        if (!OK_STATUSES.has(res.status)) {
          this.throwForFailure(res.status, null, path);
        }
        if (opts.expectJson === false) return null;
        throw new RecError(`Non-JSON success body from ${path}`, {status: res.status, cause});
      }
    }

    if (!OK_STATUSES.has(res.status)) {
      this.throwForFailure(res.status, isRecord(parsed) ? parsed : null, path);
    }
    if (res.status === 204 || rawText.trim().length === 0) return null;
    return parsed;
  }

  private throwForFailure(status: number, env: Record<string, unknown> | null, path: string): never {
    if (!env) {
      if (status === 403) throw new RecBlocked(`Edge blocked ${path}`, {status});
      if (status === 404) throw new RecError(`Unknown Rec.us route ${path}`, {status});
      throw new RecUpstreamUnavailable(`Non-JSON HTTP ${status} from ${path}`, {status});
    }
    const typeCode = String(env.type ?? '');
    const correlationId = String(env.correlationId ?? '');
    const message = String(env.message ?? '').trim();
    const obstructions = Array.isArray(env.obstructions) ? env.obstructions.filter(isRecord) : [];
    const opts: RecErrorOptions = {status, typeCode, correlationId};
    const lower = message.toLowerCase();

    if (obstructions.length > 0) {
      throw new RecObstructed(message || 'Refused by Rec.us business rule', obstructions, opts);
    }
    if (SLOT_TAKEN_MARKERS.some((marker) => lower.includes(marker))) {
      throw new RecSlotTaken(message || 'Slot already reserved', opts);
    }
    if (status === 401 || status === 419 || typeCode === 'E_UNAUTHORIZED' || typeCode === 'E_INVALID_CREDENTIALS') {
      throw new RecAuthExpired(message || 'Unauthorized', opts);
    }
    if (status === 403) throw new RecForbidden(message || 'Forbidden', opts);
    if (status === 404) throw new RecNotFound(message || 'Not found', opts);
    if (status === 409 || typeCode === 'E_CONFLICT') throw new RecSlotTaken(message || 'Conflict', opts);
    if (status === 429 || status >= 500) throw new RecUpstreamUnavailable(message || `Upstream ${status}`, opts);
    throw new RecError(message || `Request failed (${status})`, opts);
  }

  /** Fetches and caches the Rec.us sport UUID -> display name map (`GET /v1/sports`). */
  async listSports(): Promise<ReadonlyMap<string, string>> {
    if (this.sportsCache) return this.sportsCache;
    try {
      const body = await this.send('GET', '/v1/sports');
      const map = new Map<string, string>();
      for (const row of asRecordList(body)) {
        const id = typeof row.id === 'string' ? row.id.trim() : '';
        const name = typeof row.name === 'string' ? row.name.trim() : '';
        if (id && name) map.set(id, name);
      }
      this.sportsCache = map;
      return map;
    } catch (err) {
      if (err instanceof RecError) return new Map();
      throw err;
    }
  }

  /**
   * Lists parks and bookable slots for an organization or region (`GET /v1/locations/availability`).
   * Drops `regionId` when `organizationSlug` is present to avoid an empty intersection.
   */
  async listAvailability(opts: {
    readonly organizationSlug?: string;
    readonly regionId?: string;
    readonly publishedSites?: boolean;
  }): Promise<readonly Record<string, unknown>[]> {
    const organizationSlug = opts.organizationSlug?.trim() || undefined;
    const regionId = organizationSlug ? undefined : opts.regionId?.trim() || undefined;
    if (!organizationSlug && !regionId) {
      throw new Error('listAvailability requires organizationSlug or regionId');
    }
    const query = serializeJsonObjects({
      organizationSlug,
      regionId,
      publishedSites: opts.publishedSites ?? true,
    });
    const body = await this.send('GET', '/v1/locations/availability', {query});
    return asRecordList(body);
  }

  /** Reads one park's detail, courts, rules, and available slots (`GET /v1/locations/{locationId}`). */
  async getLocation(locationId: string, publishedSites: boolean = true): Promise<Record<string, unknown> | null> {
    const query = serializeJsonObjects({publishedSites});
    try {
      const body = await this.send('GET', `/v1/locations/${encodeURIComponent(locationId)}`, {query});
      return isRecord(body) ? body : null;
    } catch (err) {
      if (err instanceof RecNotFound) return null;
      throw err;
    }
  }

  /** Reads one park's occupancy and reservable schedule blocks for a date (`GET /v1/locations/{id}/schedule`). */
  async getSchedule(locationId: string, startDate: string): Promise<Record<string, unknown> | null> {
    const query = new URLSearchParams({startDate}).toString();
    try {
      const body = await this.send('GET', `/v1/locations/${encodeURIComponent(locationId)}/schedule`, {query});
      return isRecord(body) ? body : null;
    } catch (err) {
      if (err instanceof RecError) return null;
      throw err;
    }
  }

  /**
   * Quotes the authoritative price for a court slot (`GET /v1/price`).
   * Prefers `siteId` over `courtSportId` because `courtSportId` queries can return `0` for paid municipal courts.
   */
  async quotePrice(opts: {
    readonly siteId?: string | null;
    readonly courtSportId?: string | null;
    readonly reservationId?: string | null;
    readonly fromLocal?: string;
    readonly toLocal?: string;
    readonly participantUserId?: string;
  }): Promise<RecPriceQuote | null> {
    const params = new URLSearchParams();
    if (opts.participantUserId) params.set('participantUserId', opts.participantUserId);
    if (opts.reservationId) {
      params.set('reservationId', opts.reservationId);
    } else if (opts.siteId) {
      params.set('siteId', opts.siteId);
      if (opts.fromLocal) params.set('from', opts.fromLocal);
      if (opts.toLocal) params.set('to', opts.toLocal);
    } else if (opts.courtSportId) {
      params.set('courtSportId', opts.courtSportId);
      if (opts.fromLocal) params.set('from', opts.fromLocal);
      if (opts.toLocal) params.set('to', opts.toLocal);
    } else {
      throw new Error('quotePrice requires siteId, courtSportId, or reservationId');
    }

    const body = await this.send('GET', '/v1/price', {query: params.toString()});
    if (!isRecord(body)) return null;
    const priceCents = intOrNull(body.price);
    if (priceCents === null) return null;
    const discountedPriceCents = body.discountedPrice === null || body.discountedPrice === undefined ? null : intOrNull(body.discountedPrice);
    const payableCents = discountedPriceCents !== null ? discountedPriceCents : priceCents;
    return {
      priceCents,
      currency: typeof body.currency === 'string' && body.currency.trim() ? body.currency.trim() : 'USD',
      discountedPriceCents,
      discountGroupName:
        typeof body.discountGroupName === 'string' && body.discountGroupName.trim() ? body.discountGroupName.trim() : null,
      payableCents,
      purchasable: payableCents >= 0,
    };
  }

  /** Queries which sign-in methods an email supports (`POST /v1/users/sign-in-methods`). */
  async getSignInMethods(email: string): Promise<RecSignInMethods> {
    const raw = await this.send('POST', '/v1/users/sign-in-methods', {jsonBody: {data: {email}}});
    const record = isRecord(raw) ? raw : {};
    const inner = isRecord(record.data) ? record.data : record;
    const rawMethods = Array.isArray(inner.methods)
      ? inner.methods
      : Array.isArray(inner.signInMethods)
        ? inner.signInMethods
        : [];
    const methods = rawMethods.map((m) => String(m ?? '').trim()).filter((m) => m.length > 0);
    const lower = methods.map((m) => m.toLowerCase());
    return {
      methods,
      hasPassword: lower.some((m) => m.includes('password')) || inner.hasPassword === true,
      hasEmailLink: lower.some((m) => m.includes('email') || m.includes('link')) || inner.hasEmailLink === true,
      hasGoogle: lower.some((m) => m.includes('google')) || inner.hasGoogle === true,
      raw: record,
    };
  }

  /** Reads the authenticated user's Rec.us profile including their Rec.us UUID (`GET /v1/users/me`). */
  async getMe(): Promise<RecUserProfile | null> {
    const raw = await this.send('GET', '/v1/users/me');
    const record = isRecord(raw) ? (isRecord(raw.data) ? raw.data : raw) : null;
    if (!record) return null;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id) return null;
    return {
      id,
      firebaseUserId: typeof record.firebaseUserId === 'string' ? record.firebaseUserId.trim() : '',
      email: typeof record.email === 'string' ? record.email.trim() : '',
      firstName: typeof record.firstName === 'string' ? record.firstName.trim() : '',
      lastName: typeof record.lastName === 'string' ? record.lastName.trim() : '',
    };
  }

  /** Checks whether `userId` has at least one saved card on file (`GET /v1/users/{userId}/has-card-on-file`). */
  async hasCardOnFile(userId: string): Promise<boolean> {
    const raw = await this.send('GET', `/v1/users/${encodeURIComponent(userId)}/has-card-on-file`);
    if (!isRecord(raw)) return false;
    const inner = isRecord(raw.data) ? raw.data : raw;
    return inner.hasCardOnFile === true;
  }

  /** Lists masked saved payment methods for `userId` (`GET /v1/users/{userId}/payment-methods`). */
  async listPaymentMethods(
    userId: string,
    opts: {readonly organizationId?: string; readonly types?: readonly string[]} = {},
  ): Promise<readonly RecSavedPaymentMethod[]> {
    const query = serializeBrackets({
      organizationId: opts.organizationId,
      types: opts.types,
    });
    const raw = await this.send('GET', `/v1/users/${encodeURIComponent(userId)}/payment-methods`, {query});
    const parsed = asRecordList(raw)
      .filter((row) => row.archivedAt == null && row.isTransient !== true)
      .map((row): {readonly pm: RecSavedPaymentMethod; readonly priority: number} | null => {
        const id = typeof row.id === 'string' ? row.id.trim() : '';
        if (!id) return null;
        const card = isRecord(row.displayData)
          ? row.displayData
          : isRecord(row.card)
            ? row.card
            : isRecord(row.details)
              ? row.details
              : null;
        const typeRaw = card?.type ?? row.type;
        const brandRaw = card?.brand ?? row.brand ?? row.cardBrand;
        const last4Raw = card?.last4 ?? row.last4 ?? row.cardLast4;
        const expMonthRaw = card?.expMonth ?? card?.exp_month ?? row.expMonth;
        const expYearRaw = card?.expYear ?? card?.exp_year ?? row.expYear;
        const priority = intOrNull(row.priority) ?? Number.MAX_SAFE_INTEGER;
        return {
          priority,
          pm: {
            id,
            type: typeof typeRaw === 'string' && typeRaw.trim() ? typeRaw.trim() : 'card',
            brand: typeof brandRaw === 'string' && brandRaw.trim() ? brandRaw.trim() : null,
            last4: typeof last4Raw === 'string' && last4Raw.trim() ? last4Raw.trim().slice(-4) : null,
            expMonth: intOrNull(expMonthRaw),
            expYear: intOrNull(expYearRaw),
            isDefault: row.isDefault === true || row.default === true || priority === 1,
            referenceId: typeof row.referenceId === 'string' && row.referenceId.trim() ? row.referenceId.trim() : null,
          },
        };
      })
      .filter((entry): entry is {readonly pm: RecSavedPaymentMethod; readonly priority: number} => entry !== null);
    parsed.sort((a, b) => a.priority - b.priority);
    return parsed.map((entry) => entry.pm);
  }

  /** Sets a saved payment method as default (`POST /v1/users/{userId}/payment-methods/{paymentMethodId}/set-default`). */
  async setDefaultPaymentMethod(
    userId: string,
    paymentMethodId: string,
    opts: {readonly organizationId?: string} = {},
  ): Promise<void> {
    const query = serializeBrackets({organizationId: opts.organizationId});
    await this.send(
      'POST',
      `/v1/users/${encodeURIComponent(userId)}/payment-methods/${encodeURIComponent(paymentMethodId)}/set-default`,
      {query, jsonBody: {data: {}}, expectJson: false},
    );
  }

  /** Reads household members for the signed-in Rec.us account (`GET /v1/users/household-members`). */
  async getHouseholdMembers(): Promise<readonly Record<string, unknown>[]> {
    const body = await this.send('GET', '/v1/users/household-members');
    return asRecordList(body);
  }

  /** Sends a Rec.us SMS verification code to the account's phone (`POST /v1/users/mobile-totp/send`). */
  async sendMobileTotp(): Promise<void> {
    await this.send('POST', '/v1/users/mobile-totp/send', {jsonBody: {data: {}}, expectJson: false});
  }

  /** Submits a Rec.us SMS verification code (`POST /v1/users/mobile-totp/verify`). */
  async verifyMobileTotp(code: string): Promise<void> {
    await this.send('POST', '/v1/users/mobile-totp/verify', {jsonBody: {code}, expectJson: false});
  }

  /**
   * Holds a court slot on Rec.us for approximately 10 minutes (`POST /v1/reservations`).
   * Takes `siteActivityIds` in a bare JSON body (no `{data}` wrapper) and must never be retried blindly;
   * reconcile ambiguous failures by calling `getCurrentOrders()`.
   */
  async createReservation(opts: {
    readonly siteActivityIds?: readonly string[];
    readonly courtSportIds?: readonly string[];
    readonly fromDate: string;
    readonly fromTime: string;
    readonly toDate: string;
    readonly toTime: string;
    readonly participantUserId?: string;
    readonly customerUserId?: string;
    readonly obstructionOverrides?: readonly string[];
  }): Promise<RecHold> {
    const activityIds = opts.siteActivityIds ?? opts.courtSportIds ?? [];
    if (activityIds.length === 0) {
      throw new Error('createReservation requires at least one siteActivityId');
    }
    const payload: Record<string, unknown> = {
      siteActivityIds: [...activityIds],
      from: {date: opts.fromDate, time: opts.fromTime},
      to: {date: opts.toDate, time: opts.toTime},
    };
    if (opts.participantUserId) payload.participantUserId = opts.participantUserId;
    if (opts.customerUserId) payload.customerUserId = opts.customerUserId;
    const query =
      opts.obstructionOverrides && opts.obstructionOverrides.length > 0
        ? serializeBrackets({obstructionOverrides: opts.obstructionOverrides})
        : '';
    const raw = await this.send('POST', '/v1/reservations', {query, jsonBody: payload});
    const rawRecord = isRecord(raw) ? raw : {};
    const data = isRecord(rawRecord.data) ? rawRecord.data : null;
    const orderId = data && typeof data.id === 'string' && data.id.trim() ? data.id.trim() : null;
    const itemsRaw = data && Array.isArray(data.items) ? data.items : [];
    const orderItemIds = itemsRaw
      .filter(isRecord)
      .map((item) => String(item.id ?? '').trim())
      .filter((id) => id.length > 0);
    if (orderItemIds.length === 0) {
      throw new RecError('Rec.us hold returned no order item ids');
    }
    return {orderId, orderItemIds, raw: rawRecord};
  }

  /** Lists pending cart orders (`GET /v1/orders/current`). */
  async getCurrentOrders(opts: {readonly organizationId?: string; readonly customerUserId?: string} = {}): Promise<
    readonly Record<string, unknown>[]
  > {
    const query = serializeBrackets({
      organizationId: opts.organizationId,
      customerUserId: opts.customerUserId,
    });
    const body = await this.send('GET', '/v1/orders/current', {query});
    const list = asRecordList(body);
    if (list.length > 0) return list;
    if (isRecord(body) && isRecord(body.data) && typeof body.data.id === 'string') {
      return [body.data];
    }
    if (isRecord(body) && typeof body.id === 'string') {
      return [body];
    }
    return [];
  }

  /** Releases one held order item (`DELETE /v1/order-items/{orderItemId}`). */
  async releaseOrderItem(orderItemId: string): Promise<void> {
    await this.send('DELETE', `/v1/order-items/${encodeURIComponent(orderItemId)}`, {expectJson: false});
  }

  /** Deletes an entire pending order (`DELETE /v1/orders/{orderId}`). */
  async releaseOrder(orderId: string): Promise<void> {
    await this.send('DELETE', `/v1/orders/${encodeURIComponent(orderId)}`, {expectJson: false});
  }

  /**
   * Opens a card payment, settles a free (`amountCents: 0`) order, or executes a saved-card charge when
   * `paymentMethodId` is provided (`POST /v1/orders/{orderId}/pay`).
   */
  async payOrder(
    orderId: string,
    opts: {
      readonly amountCents: number;
      readonly paymentMethodType?: 'card-online' | 'free';
      readonly paymentMethodId?: string;
      readonly selectedOrderItemIds?: readonly string[];
      readonly distributions?: Readonly<Record<string, number>>;
      readonly onSession?: boolean;
    },
  ): Promise<RecPaymentHandoff> {
    const methodType = opts.paymentMethodType ?? (opts.amountCents === 0 ? 'free' : 'card-online');
    const paymentEntry: Record<string, unknown> = {
      paymentMethodType: methodType,
      amountCents: opts.amountCents,
      ...(opts.paymentMethodId ? {paymentMethodId: opts.paymentMethodId} : {}),
    };
    const data: Record<string, unknown> = {
      payments: [paymentEntry],
      ...(opts.onSession !== undefined ? {onSession: opts.onSession} : {}),
    };
    if (opts.selectedOrderItemIds && opts.selectedOrderItemIds.length > 0) {
      data.selectedOrderItemIds = [...opts.selectedOrderItemIds];
    }
    if (opts.distributions && Object.keys(opts.distributions).length > 0) {
      data.distributions = {...opts.distributions};
    }
    const raw = await this.send('POST', `/v1/orders/${encodeURIComponent(orderId)}/pay`, {
      query: serializeJsonObjects({include: ['order']}),
      jsonBody: {data},
    });
    const {clientSecret, paymentIntentId} = extractStripeHandoff(raw);
    const rawObj = isRecord(raw) ? raw : {};
    const dataObj = isRecord(rawObj.data) ? rawObj.data : null;
    const transactionEventId =
      typeof dataObj?.id === 'string' && dataObj.id.trim() ? dataObj.id.trim() : null;
    const transactionEventStatus =
      typeof dataObj?.status === 'string' && dataObj.status.trim() ? dataObj.status.trim() : null;
    const lowerStatus = (transactionEventStatus ?? '').toLowerCase();
    const succeeded = lowerStatus === 'succeeded' || lowerStatus === 'completed' || lowerStatus === 'fulfilled';
    const requiresAction = lowerStatus === 'requires_action' || lowerStatus === 'requires_confirmation';
    return {
      clientSecret,
      paymentIntentId,
      orderId,
      amountCents: opts.amountCents,
      transactionEventId,
      transactionEventStatus,
      succeeded,
      requiresAction,
      raw: rawObj,
    };
  }

  /** Lists bookings belonging to `userId` (`GET /v1/users/{userId}/bookings`). */
  async listBookings(
    userId: string,
    query: Readonly<Record<string, unknown>> = {timeStatuses: ['future']},
  ): Promise<readonly RecBookingRow[]> {
    const body = await this.send('GET', `/v1/users/${encodeURIComponent(userId)}/bookings`, {
      query: serializeBrackets(query),
    });
    return asRecordList(body).map(normalizeBookingRow);
  }

  /** Cancels one or more confirmed Rec.us bookings (`POST /v1/bookings/bulk-cancel`). */
  async cancelBookings(bookingIds: readonly string[]): Promise<void> {
    if (bookingIds.length === 0) throw new Error('cancelBookings requires at least one bookingId');
    await this.send('POST', '/v1/bookings/bulk-cancel', {
      jsonBody: {data: {bookingIds: [...bookingIds]}},
      expectJson: false,
    });
  }
}
