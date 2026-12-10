import {describe, expect, it} from 'vitest';
import {instantFromUnixSeconds, nowInstant, unixSecondsFromInstant} from './instant.js';

describe('Instant', () => {
  it('formats Unix seconds as UTC ISO 8601 with three decimals and Z', () => {
    expect(instantFromUnixSeconds(1_796_589_679)).toBe('2026-12-06T20:41:19.000Z');
  });

  it('round-trips through Unix seconds', () => {
    expect(unixSecondsFromInstant(instantFromUnixSeconds(1_796_589_679))).toBe(1_796_589_679);
  });

  it('derives the current Instant from the LanePayments clock in seconds', () => {
    expect(nowInstant(0)).toBe('1970-01-01T00:00:00.000Z');
  });

  it('refuses a non-integer or non-finite number of seconds', () => {
    expect(() => instantFromUnixSeconds(Number.NaN)).toThrow(RangeError);
    expect(() => instantFromUnixSeconds(1.5)).toThrow(RangeError);
  });

  it('refuses any other spelling of a time', () => {
    expect(() => unixSecondsFromInstant('2026-12-06T20:41:19Z')).toThrow(RangeError);
    expect(() => unixSecondsFromInstant('2026-12-06T20:41:19.000+00:00')).toThrow(RangeError);
    expect(() => unixSecondsFromInstant('2026-12-06T20:41:19.000z')).toThrow(RangeError);
    expect(() => unixSecondsFromInstant('2026-99-99T99:99:99.999Z')).toThrow(RangeError);
    expect(() => unixSecondsFromInstant('2026-02-30T00:00:00.000Z')).toThrow(RangeError);
  });

  it('orders Instants correctly as strings', () => {
    expect(instantFromUnixSeconds(9) < instantFromUnixSeconds(10)).toBe(true);
  });
});
