/**
 * @file The buyer fields that a wallet discloses on an open payment mandate: `BuyerInfo` and its `PostalAddress`,
 * their readers, the check that tells which fields a wallet disclosed, and the union of buyer field lists. Part of the
 * `lib` leaf, because the catalog, the mandates, the checkout and the engine use them. The names of the
 * buyer fields are the keys of `DisclosedBuyer`; the proto enum `BuyerField` must name the same fields, and the
 * compiler refuses a call that passes a `BuyerField` that `DisclosedBuyer` does not have.
 */

/** The part of a disclosed address that the field checks read: the first line and the country. */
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

/** True when `value` is a calendar date `YYYY-MM-DD` that exists, such as `2000-02-29`; never for a time. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** True when the buyer disclosed the field: an address needs `line1` and `country`, and a date of birth must be a calendar date. */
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
 * A postal address that a wallet disclosed, in local form: `postalCode` here is `postal_code` on the wire. Every
 * field is optional, and `normalizePostalAddress` keeps only the fields that have text.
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
 * Merchant-safe buyer fields a wallet disclosed on a verified `OpenPaymentMandate`
 * (inline `buyer` or RFC 9901 SD-JWT selective disclosures). Never carries `payment_details`.
 */
export type BuyerInfo = {
  email?: string;
  phone?: string;
  name?: string;
  shipping_address?: PostalAddress;
  billing_address?: PostalAddress;
  /** The date of birth, a calendar date `YYYY-MM-DD`; `normalizeBuyerInfo` drops any other value. */
  date_of_birth?: string;
};

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Reads a `PostalAddress` from a record with camelCase, snake_case or schema.org keys, for example `postal_code`,
 * `zip` or `address_locality`. It trims each text value and drops an empty one. Answers `undefined` when `raw` is not
 * a record or has no field with text.
 */
export function normalizePostalAddress(raw: unknown): PostalAddress | undefined {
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
 * Reads merchant-safe `BuyerInfo` from a verified `OpenPaymentMandate` payload, its nested `buyer`
 * claim, or its disclosed SD-JWT claims. It reads a date of birth only as `date_of_birth`, and only when it is a
 * calendar date. Never reads `payment_details`; answers `null` when no field is present.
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

/**
 * Answers the union of the buyer field lists in first-seen order, with no duplicate. An `undefined` list adds
 * nothing.
 */
export function mergeBuyerFields<F extends string>(...lists: ReadonlyArray<readonly F[] | undefined>): F[] {
  return [...new Set(lists.flatMap((list) => list ?? []))];
}
