/**
 * @file Conversions between Unix seconds and an `Instant`. Part of the `lib` leaf; the stores, the mandate data
 * and the engine use them.
 */

/**
 * A point in time as ISO 8601 text in UTC with three decimals and a capital `Z`, for example
 * `2026-10-14T18:00:00.000Z`.
 */
export type Instant = string;

const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** True when `value` is an `Instant` of a time that exists, such as `2026-10-14T18:00:00.000Z`. */
export function isInstant(value: unknown): value is Instant {
  if (typeof value !== 'string' || !INSTANT_RE.test(value)) return false;
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}

/** Answers the `Instant` of integer Unix seconds. Throws a `RangeError` for a number that is not an integer. */
export function instantFromUnixSeconds(seconds: number): Instant {
  if (!Number.isInteger(seconds)) {
    throw new RangeError(`Unix seconds must be an integer; got ${String(seconds)}`);
  }
  return new Date(seconds * 1000).toISOString();
}

/** Answers the whole Unix seconds of an `Instant`. Throws a `RangeError` for any other spelling of a time. */
export function unixSecondsFromInstant(instant: Instant): number {
  if (!isInstant(instant)) {
    throw new RangeError(`not an Instant (ISO 8601 UTC with three decimals and Z): ${instant}`);
  }
  return Math.floor(Date.parse(instant) / 1000);
}

/** Answers the `Instant` of `nowSec`, the current time in Unix seconds that the caller read from its clock. */
export function nowInstant(nowSec: number): Instant {
  return instantFromUnixSeconds(nowSec);
}
