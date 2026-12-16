/**
 * @file The buyer fields that a wallet discloses on an open payment mandate, and their readers. The keys of
 * `DisclosedBuyer` name the buyer fields. The proto enum `BuyerField` must name the same ones, and the compiler refuses
 * a `BuyerField` that `DisclosedBuyer` does not have.
 */

/** The part of a disclosed address that `hasBuyerField` reads. */
type Address = {readonly line1?: string; readonly country?: string};

/** The buyer fields that a wallet disclosed, in either the SDK shape or the contract shape. */
export type DisclosedBuyer = {
  readonly email?: string;
  readonly phone?: string;
  readonly name?: string;
  readonly shipping_address?: Address;
  readonly billing_address?: Address;
  readonly date_of_birth?: string;
};

/** True when `value` is a `YYYY-MM-DD` date that exists, such as `2000-02-29`. */
function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** True when the buyer disclosed the field. An address needs `line1` and `country`, and a date of birth must be a calendar date. */
export function hasBuyerField(buyer: DisclosedBuyer | null | undefined, field: keyof DisclosedBuyer): boolean {
  if (!buyer) return false;
  switch (field) {
    case 'shipping_address':
    case 'billing_address':
      return Boolean(buyer[field]?.line1 && buyer[field]?.country);
    case 'date_of_birth':
      return isCalendarDate(buyer.date_of_birth);
    default:
      return Boolean(buyer[field]);
  }
}

/**
 * A postal address that a wallet disclosed. `postalCode` is `postal_code` on the wire. `normalizePostalAddress` keeps
 * only the fields that have text.
 */
export type PostalAddress = {
  recipient?: string;
  line1?: string;
  line2?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
};

/**
 * The merchant-safe buyer fields that a wallet disclosed on a verified `OpenPaymentMandate`, inline as `buyer` or as
 * RFC 9901 SD-JWT selective disclosures. It never carries `payment_details`.
 */
export type BuyerInfo = {
  email?: string;
  phone?: string;
  name?: string;
  shipping_address?: PostalAddress;
  billing_address?: PostalAddress;
  /** A `YYYY-MM-DD` calendar date. `normalizeBuyerInfo` drops any other value. */
  date_of_birth?: string;
};

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Reads a `PostalAddress` from a record with camelCase, snake_case or schema.org keys. It trims each text value and
 * drops an empty one. Answers `undefined` when `raw` is not a record or has no field with text.
 */
function normalizePostalAddress(raw: unknown): PostalAddress | undefined {
  if (!isRecord(raw)) return undefined;
  const address: PostalAddress = {
    recipient: text(raw.recipient) ?? text(raw.name),
    line1: text(raw.line1) ?? text(raw.street_address) ?? text(raw.streetAddress) ?? text(raw.street),
    line2: text(raw.line2),
    city: text(raw.city) ?? text(raw.locality) ?? text(raw.address_locality),
    region: text(raw.region) ?? text(raw.state) ?? text(raw.address_region),
    postalCode: text(raw.postalCode) ?? text(raw.postal_code) ?? text(raw.zip) ?? text(raw.postal),
    country: text(raw.country) ?? text(raw.country_code) ?? text(raw.address_country),
  };
  const present = Object.entries(address).filter(([, v]) => v !== undefined);
  return present.length > 0 ? (Object.fromEntries(present) as PostalAddress) : undefined;
}

function normalizeName(raw: unknown): string | undefined {
  if (!isRecord(raw)) return text(raw);
  return (
    text(raw.name) ??
    (text([text(raw.given_name) ?? text(raw.givenName), text(raw.family_name) ?? text(raw.familyName)].filter(Boolean).join(' ')))
  );
}

/**
 * Reads `BuyerInfo` from a verified `OpenPaymentMandate` payload, its nested `buyer` claim or its disclosed SD-JWT
 * claims. It reads a date of birth only from `date_of_birth`, and only when it is a calendar date. It never reads
 * `payment_details`, and answers `null` when no field is present.
 */
export function normalizeBuyerInfo(source: Record<string, unknown> | null | undefined): BuyerInfo | null {
  if (!isRecord(source)) return null;
  const nested = isRecord(source.buyer) ? source.buyer : null;
  const pick = (...keys: string[]): unknown => {
    for (const k of keys) {
      if (nested?.[k] !== undefined) return nested[k];
      if (source[k] !== undefined) return source[k];
    }
    return undefined;
  };
  const dateOfBirth = pick('date_of_birth');
  const buyer: BuyerInfo = {
    email: text(pick('email', 'lane.email')),
    phone: text(pick('phone', 'phone_number', 'lane.phone')),
    name: normalizeName(pick('name', 'legal_name', 'lane.legal_name')),
    shipping_address: normalizePostalAddress(pick('shipping_address', 'shippingAddress', 'lane.shipping_address', 'address')),
    billing_address: normalizePostalAddress(pick('billing_address', 'billingAddress', 'lane.billing_address')),
    date_of_birth: isCalendarDate(dateOfBirth) ? dateOfBirth : undefined,
  };
  const present = Object.entries(buyer).filter(([, v]) => v !== undefined);
  return present.length > 0 ? (Object.fromEntries(present) as BuyerInfo) : null;
}
