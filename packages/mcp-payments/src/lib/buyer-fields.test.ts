import {describe, expect, expectTypeOf, it} from 'vitest';
import {hasBuyerField, normalizeBuyerInfo, type DisclosedBuyer} from './buyer-fields.js';
import {buyerFieldCodec, type BuyerField} from './proto.js';

describe('disclosed buyer fields', () => {
  it('counts an address only with line1 and country, and a date of birth only when it is a calendar date', () => {
    expect(hasBuyerField({shipping_address: {line1: '1 Main St'}}, 'shipping_address')).toBe(false);
    expect(hasBuyerField({shipping_address: {line1: '1 Main St', country: 'US'}}, 'shipping_address')).toBe(true);
    expect(hasBuyerField({date_of_birth: '1990-04-30'}, 'date_of_birth')).toBe(true);
    expect(hasBuyerField({date_of_birth: '1990-02-30'}, 'date_of_birth')).toBe(false);
    expect(hasBuyerField({date_of_birth: '1990-04-30T00:00:00Z'}, 'date_of_birth')).toBe(false);
    expect(hasBuyerField({date_of_birth: ''}, 'date_of_birth')).toBe(false);
    expect(hasBuyerField(null, 'email')).toBe(false);
  });

  it('checks exactly the fields of the proto BuyerField', () => {
    expectTypeOf<keyof DisclosedBuyer>().toEqualTypeOf<BuyerField>();
  });
});

describe('buyer fields', () => {
  it('lists the six fulfillment fields and no payment credential', () => {
    expect(buyerFieldCodec.values).toEqual(['email', 'phone', 'name', 'shipping_address', 'billing_address', 'date_of_birth']);
    expect(buyerFieldCodec.values as readonly string[]).not.toContain('payment_details');
  });

  it('normalizes disclosed claims into BuyerInfo and drops payment_details', () => {
    expect(
      normalizeBuyerInfo({
        email: ' alice@example.com ',
        legal_name: {given_name: 'Alice', family_name: 'Lovelace'},
        address: {street_address: '1 Main St', locality: 'Oakland', postal_code: '94607', country_code: 'US'},
        payment_details: {type: 'network_token'},
      }),
    ).toEqual({
      email: 'alice@example.com',
      name: 'Alice Lovelace',
      shipping_address: {line1: '1 Main St', city: 'Oakland', postalCode: '94607', country: 'US'},
    });
    expect(normalizeBuyerInfo({buyer: {phone: '+14155550100'}, email: 'x@example.com'})).toEqual({
      email: 'x@example.com',
      phone: '+14155550100',
    });
    expect(normalizeBuyerInfo({payment_details: {type: 'network_token'}})).toBeNull();
    expect(normalizeBuyerInfo(null)).toBeNull();
  });

  it('reads a date of birth only as date_of_birth and only as a calendar date', () => {
    expect(normalizeBuyerInfo({date_of_birth: '1990-04-30'})).toEqual({date_of_birth: '1990-04-30'});
    expect(normalizeBuyerInfo({buyer: {date_of_birth: '2000-02-29'}})).toEqual({date_of_birth: '2000-02-29'});
    for (const value of ['1990-02-30', '2001-02-29', '1990-4-30', '1990-04-30T00:00:00Z', '04/30/1990', 19900430, true]) {
      expect(normalizeBuyerInfo({date_of_birth: value, email: 'a@example.com'})).toEqual({email: 'a@example.com'});
    }
    for (const key of ['dateOfBirth', 'birthdate', 'dob', 'lane.date_of_birth', 'age_over_21']) {
      expect(normalizeBuyerInfo({[key]: '1990-04-30'})).toBeNull();
    }
  });

});
