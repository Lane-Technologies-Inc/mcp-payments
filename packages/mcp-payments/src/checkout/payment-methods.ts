/**
 * @file Non-PCI vaulted card summaries (`SavedCard`, `WireSavedCard`) and their conversions between camelCase SDK form,
 * snake_case wire form, and protobuf `SavedCard`.
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {SavedCard as ProtoSavedCard, SavedCardSchema} from '@getonlane/mcp-payments-proto/common/v1';

/**
 * Non-PCI summary of a vaulted card on file scoped to one `(merchant, customer)`: the SDK form of the proto
 * `SavedCard`. It never carries a card number or a security code.
 */
export type SavedCard = {
  cardId: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  label?: string;
  isDefault?: boolean;
  autoChargeAllowed?: boolean;
};

/** Wire spelling of `SavedCard` in Lane API bodies and agent-facing checkout handoffs. */
export type WireSavedCard = {
  card_id: string;
  brand: string;
  last4: string;
  exp_month: number;
  exp_year: number;
  label?: string;
  is_default?: boolean;
  auto_charge_allowed?: boolean;
};

/** Converts a proto `SavedCard` to a `SavedCard`. */
export function savedCardFromProto(p: ProtoSavedCard): SavedCard {
  return {
    cardId: p.cardId,
    brand: p.brand,
    last4: p.last4,
    expMonth: p.expMonth,
    expYear: p.expYear,
    ...(p.label !== undefined ? {label: p.label} : {}),
    ...(p.isDefault !== undefined ? {isDefault: p.isDefault} : {}),
    ...(p.autoChargeAllowed !== undefined ? {autoChargeAllowed: p.autoChargeAllowed} : {}),
  };
}

/** Converts a `SavedCard` to a proto `SavedCard` init shape. */
export function savedCardToProto(c: SavedCard): MessageInitShape<typeof SavedCardSchema> {
  return {
    cardId: c.cardId,
    brand: c.brand,
    last4: c.last4,
    expMonth: c.expMonth,
    expYear: c.expYear,
    ...(c.label !== undefined ? {label: c.label} : {}),
    ...(c.isDefault !== undefined ? {isDefault: c.isDefault} : {}),
    ...(c.autoChargeAllowed !== undefined ? {autoChargeAllowed: c.autoChargeAllowed} : {}),
  };
}

/** Converts a `WireSavedCard` to a `SavedCard`. It drops an empty `label`. */
export function savedCardFromWire(raw: WireSavedCard): SavedCard {
  return {
    cardId: raw.card_id,
    brand: raw.brand,
    last4: raw.last4,
    expMonth: raw.exp_month,
    expYear: raw.exp_year,
    ...(raw.label ? {label: raw.label} : {}),
    ...(raw.is_default !== undefined ? {isDefault: raw.is_default} : {}),
    ...(raw.auto_charge_allowed !== undefined ? {autoChargeAllowed: raw.auto_charge_allowed} : {}),
  };
}

/** Converts a `SavedCard` to a `WireSavedCard`. It drops an empty `label`. */
export function savedCardToWire(card: SavedCard): WireSavedCard {
  return {
    card_id: card.cardId,
    brand: card.brand,
    last4: card.last4,
    exp_month: card.expMonth,
    exp_year: card.expYear,
    ...(card.label ? {label: card.label} : {}),
    ...(card.isDefault !== undefined ? {is_default: card.isDefault} : {}),
    ...(card.autoChargeAllowed !== undefined ? {auto_charge_allowed: card.autoChargeAllowed} : {}),
  };
}

/**
 * Answers the `SavedCard` of a checkout session's `payment_method`, or `undefined` when the session has none or its
 * `card_id` is blank.
 */
export const outboundSavedCard = (raw: WireSavedCard | undefined): SavedCard | undefined =>
  raw && typeof raw.card_id === 'string' && raw.card_id.trim() ? savedCardFromWire(raw) : undefined;

/**
 * Merges local and wire saved cards into one wire list with one entry for each card id. A wire card replaces a local
 * card with the same id.
 */
export const mergeSavedCards = (
  cards?: readonly SavedCard[],
  wire?: readonly WireSavedCard[],
): WireSavedCard[] => {
  const byId = new Map<string, WireSavedCard>();
  for (const c of cards ?? []) byId.set(c.cardId, savedCardToWire(c));
  for (const c of wire ?? []) byId.set(c.card_id, c);
  return [...byId.values()];
};
