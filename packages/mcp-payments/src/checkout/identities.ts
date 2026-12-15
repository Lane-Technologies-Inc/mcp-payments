/**
 * @file Caller and actor identities, buyer identity and history types, protobuf conversions, the `LaneIdentities`
 * contract, and `HttpIdentities` over `IdentityService`.
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {Transport} from '@connectrpc/connect';
import type {Actor, ActorSchema, Caller, CallerSchema} from '@getonlane/mcp-payments-proto/common/v1';
import type {
  GetIdentityHistoryRequest as ProtoGetIdentityHistoryRequest,
  GetIdentityHistoryRequestSchema,
  HistoryEntry as ProtoHistoryEntry,
  HistoryEntrySchema,
  IdentityHistory as ProtoIdentityHistory,
  IdentityHistorySchema,
  IdentityRecord as ProtoIdentityRecord,
  IdentityRecordSchema,
  ListIdentitiesRequest as ProtoListIdentitiesRequest,
  ListIdentitiesRequestSchema,
  UpdateIdentityRequest as ProtoUpdateIdentityRequest,
  UpdateIdentityRequestSchema,
  VaultIdentityPaymentMethodRequest as ProtoVaultIdentityPaymentMethodRequest,
  VaultIdentityPaymentMethodRequestSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {LINE_ITEM, type LineItem} from '../line-items/prices.js';
import {safeScheme} from '../lib/common.js';
import type {Instant} from '../lib/instant.js';
import type {JsonValue} from '../lib/json.js';
import {
  buyerCheckoutStatusCodec,
  buyerIdentitiesSortCodec,
  centsFromProto,
  centsToProto,
  instantFromProto,
  instantToProto,
  jsonObject,
  type BuyerCheckoutStatus,
  type BuyerIdentitiesSort,
} from '../lib/proto.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {PaymentReceiptMandate} from '../mandates/receipts.js';
import {LaneManagedApiError, answerOf, noOutcome, processorClients, type ProcessorClients} from '../transport/connect.js';
import {savedCardFromProto, savedCardToProto, type SavedCard} from './payment-methods.js';

/**
 * Caller identity resolved by the merchant's own existing authentication
 * middleware (e.g. Auth0, Okta, Clerk, Stytch, custom OAuth 2.1 AS).
 *
 * `@getonlane/mcp-payments` never verifies access tokens, acts as an OAuth AS,
 * or enforces OAuth scopes — it consumes `{sub, clientResource?}` from `lane.as(caller)` / `resolveCaller`.
 * `sub` identifies the end user (`token.sub`) and scopes carts and checkouts; optional `clientResource` is the
 * canonical HTTPS resource URL (or CIMD URL) of the calling AI agent so Lane and the merchant can track which agent
 * initiated each call and checkout.
 */
export type CallerIdentity = {
  sub: string;
  clientResource?: string;
};

/** Who a checkout call acts for: one end user, or the merchant itself. */
export type CheckoutActor = CallerIdentity | 'merchant';

/**
 * The merchant's function that answers the caller of a request context, at once or as a promise. `null` or
 * `undefined` means that no caller is authenticated. `LanePaymentsConfig.resolveCaller` takes it, and a
 * client of `lane.fromContext(ctx)` calls it with `ctx` on its first operation.
 */
export type ResolveCaller<Ctx = unknown> = (
  ctx: Ctx,
) => CallerIdentity | null | undefined | Promise<CallerIdentity | null | undefined>;

/**
 * Validates and canonicalizes an optional `clientResource` URL string (`https:`, or `http:` on localhost, with no
 * embedded credentials or fragment). Answers `undefined` when absent, the canonical URL string when valid, or `null`
 * when invalid.
 */
export function normalizeClientResource(raw: unknown): string | undefined | null {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '' || !safeScheme(parsed)) {
    return null;
  }
  return parsed.href;
}

/**
 * Answers a copy of `raw` with `sub` and optional canonical `clientResource`, or `null` when `sub` is missing, is not
 * a string or is blank, or when `clientResource` is present but not a valid https URL (or http on localhost). It does
 * not trim `sub`.
 */
export function normalizeCaller(raw: CallerIdentity | null | undefined): CallerIdentity | null {
  if (!raw) return null;
  if (typeof raw.sub !== 'string' || raw.sub.trim() === '') return null;
  const clientResource = normalizeClientResource(raw.clientResource);
  if (clientResource === null) return null;
  return clientResource !== undefined ? {sub: raw.sub, clientResource} : {sub: raw.sub};
}

/** Converts a `CallerIdentity` to the proto `Caller` init shape. */
export const callerToProto = (c: CallerIdentity): MessageInitShape<typeof CallerSchema> => ({
  sub: c.sub,
  ...(c.clientResource !== undefined ? {clientResource: c.clientResource} : {}),
});

/** Reads a `CallerIdentity` from a proto `Caller`; absent returns `null`. */
export const callerFromProto = (c: Caller | undefined): CallerIdentity | null => {
  if (!c) return null;
  return c.clientResource !== undefined && c.clientResource !== ''
    ? {sub: c.sub, clientResource: c.clientResource}
    : {sub: c.sub};
};

/** The conversion of a `CheckoutActor` to and from the proto `Actor`. */
export const ACTOR = {
  /** Answers the proto `Actor` init shape of `a`. */
  toProto: (a: CheckoutActor): MessageInitShape<typeof ActorSchema> =>
    a === 'merchant' ? {type: {case: 'merchant', value: {}}} : {type: {case: 'caller', value: callerToProto(a)}},
  /** Reads a proto `Actor`; an absent actor, or one with no member, answers `null`. */
  fromProto(a: Actor | undefined): CheckoutActor | null {
    switch (a?.type.case) {
      case 'merchant':
        return 'merchant';
      case 'caller':
        return callerFromProto(a.type.value);
      default:
        return null;
    }
  },
};

/**
 * One checkout in a buyer's history: the SDK form of the proto `HistoryEntry`. It holds the last recorded status, the
 * ids, the signed cart lines, the amount in integer cents, the saved card summary and the proof hash of the delivery.
 */
export type BuyerHistoryEntry = {
  checkoutId: string;
  status: BuyerCheckoutStatus;
  orderId?: string;
  paymentId?: string;
  paymentMandateId?: string;
  toolName?: string;
  lineItems: LineItem[];
  amountCents: number;
  currency: string;
  paymentMethod?: SavedCard;
  proofHash?: string;
  createdAt?: Instant;
  updatedAt?: Instant;
};

/** Summary counts and spend totals over all checkouts of a buyer. */
export type BuyerHistorySummary = {
  checkoutCount: number;
  totalSpentCents: number;
  currency?: string;
};

/**
 * The answer of `LaneIdentities.history`: the SDK form of the proto `IdentityHistory`. It holds the entries, newest
 * first, and a summary of all the checkouts of the buyer. `totalSpentCents` leaves out cancelled checkouts, and
 * `currency` is `USD` when the summary counts a checkout.
 */
export type BuyerHistoryResult = {
  buyerId: string;
  summary?: BuyerHistorySummary;
  history: BuyerHistoryEntry[];
};

/**
 * The input of `extractBuyerId`: the claims that it reads from the verified open payment mandate and payment receipt,
 * and the merchant origin. Without `merchantOrigin`, it takes the origin of the first `aud` of the receipt.
 */
export type ExtractBuyerIdInput = {
  mandate?: Partial<Pick<OpenPaymentMandate, 'buyer_id' | 'iss' | 'sub' | 'cnf'>> | null;
  receipt?: Partial<Pick<PaymentReceiptMandate, 'buyer_id' | 'iss' | 'aud'>> | null;
  merchantOrigin?: URL;
};

/**
 * One buyer of one merchant: the SDK form of the proto `IdentityRecord`. It holds no name, email, address or card
 * number. `metadata` is flat merchant data, and `createdAt` and `updatedAt` are `Instant`s.
 */
export type BuyerIdentity = {
  buyerId: string;
  customerId?: string;
  defaultCardId?: string;
  metadata?: Record<string, JsonValue>;
  createdAt?: Instant;
  updatedAt?: Instant;
};

/**
 * The patch of `LaneIdentities.update`: the SDK form of the proto `UpdateIdentityRequest` without `buyerId`. The empty
 * string clears `customerId` or `defaultCardId`, and `metadata` merges into the stored metadata. When the patch links
 * a `customerId`, the engine's store removes it from another buyer that had it.
 */
export type UpdateBuyerIdentityInput = {
  customerId?: string;
  defaultCardId?: string;
  metadata?: Readonly<Record<string, JsonValue>>;
};

/** The query of `LaneIdentities.list`: the SDK form of the proto `ListIdentitiesRequest`. `sort` is `last_seen` when absent. */
export type ListBuyerIdentitiesQuery = {
  customerId?: string;
  sort?: BuyerIdentitiesSort;
  limit?: number;
};

/** The query of `LaneIdentities.history`: the SDK form of the proto `GetIdentityHistoryRequest` without `buyerId`. */
export type ListBuyerHistoryQuery = {
  status?: BuyerCheckoutStatus;
  limit?: number;
};

/** Card-vaulting source from a checkout whose hosted card page tokenized the card. */
export type VaultFromCheckoutInput = {
  checkoutId: string;
  label?: string;
  isDefault?: boolean;
  autoChargeAllowed?: boolean;
};

/** Card-vaulting source from a hosted-fields payment method token. */
export type VaultFromTokenInput = {
  paymentMethodToken: string;
  cardFingerprint: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  label?: string;
  isDefault?: boolean;
  autoChargeAllowed?: boolean;
};

/**
 * The input of `LaneIdentities.vaultPaymentMethod`: the SDK form of the proto `VaultIdentityPaymentMethodRequest`
 * without `buyerId`. `source` is `fromCheckout`, the card that a checkout already tokenized, or `fromToken`, a token
 * that Lane's hosted fields made. It never carries a card number or a CVC.
 */
export type VaultIdentityPaymentMethodInput = {
  source:
    | {case: 'fromCheckout'; value: VaultFromCheckoutInput}
    | {case: 'fromToken'; value: VaultFromTokenInput}
    | {case: undefined; value?: undefined};
};

/** Converts a proto `IdentityRecord` to a `BuyerIdentity`. */
export function identityFromProto(p: ProtoIdentityRecord, field = 'identity'): BuyerIdentity {
  return {
    buyerId: p.buyerId,
    ...(p.customerId !== undefined ? {customerId: p.customerId} : {}),
    ...(p.defaultCardId !== undefined ? {defaultCardId: p.defaultCardId} : {}),
    ...(p.metadata !== undefined ? {metadata: p.metadata as Record<string, JsonValue>} : {}),
    ...(p.createdAt ? {createdAt: instantFromProto(p.createdAt, `${field}.created_at`)} : {}),
    ...(p.updatedAt ? {updatedAt: instantFromProto(p.updatedAt, `${field}.updated_at`)} : {}),
  };
}

/** Converts a `BuyerIdentity` to a proto `IdentityRecord` init shape. */
export function identityToProto(i: BuyerIdentity): MessageInitShape<typeof IdentityRecordSchema> {
  return {
    buyerId: i.buyerId,
    ...(i.customerId !== undefined ? {customerId: i.customerId} : {}),
    ...(i.defaultCardId !== undefined ? {defaultCardId: i.defaultCardId} : {}),
    ...(i.metadata !== undefined ? {metadata: jsonObject(i.metadata, 'identity.metadata')} : {}),
    ...(i.createdAt !== undefined ? {createdAt: instantToProto(i.createdAt, 'identity.created_at')} : {}),
    ...(i.updatedAt !== undefined ? {updatedAt: instantToProto(i.updatedAt, 'identity.updated_at')} : {}),
  };
}

/** Converts a proto `HistoryEntry` to a `BuyerHistoryEntry`. */
export function historyEntryFromProto(p: ProtoHistoryEntry, field = 'entry'): BuyerHistoryEntry {
  return {
    checkoutId: p.checkoutId,
    status: buyerCheckoutStatusCodec.fromProto(p.status, `${field}.status`),
    ...(p.orderId !== undefined ? {orderId: p.orderId} : {}),
    ...(p.paymentId !== undefined ? {paymentId: p.paymentId} : {}),
    ...(p.paymentMandateId !== undefined ? {paymentMandateId: p.paymentMandateId} : {}),
    ...(p.toolName !== undefined ? {toolName: p.toolName} : {}),
    lineItems: p.lineItems.map((l, i) => LINE_ITEM.fromProto(l, `${field}.line_items[${i}]`)),
    amountCents: centsFromProto(p.amountCents, `${field}.amount_cents`),
    currency: p.currency,
    ...(p.paymentMethod ? {paymentMethod: savedCardFromProto(p.paymentMethod)} : {}),
    ...(p.proofHash !== undefined ? {proofHash: p.proofHash} : {}),
    ...(p.createdAt ? {createdAt: instantFromProto(p.createdAt, `${field}.created_at`)} : {}),
    ...(p.updatedAt ? {updatedAt: instantFromProto(p.updatedAt, `${field}.updated_at`)} : {}),
  };
}

/** Converts a `BuyerHistoryEntry` to a proto `HistoryEntry` init shape. */
export function historyEntryToProto(e: BuyerHistoryEntry): MessageInitShape<typeof HistoryEntrySchema> {
  return {
    checkoutId: e.checkoutId,
    status: buyerCheckoutStatusCodec.toProto(e.status, 'entry.status'),
    ...(e.orderId !== undefined ? {orderId: e.orderId} : {}),
    ...(e.paymentId !== undefined ? {paymentId: e.paymentId} : {}),
    ...(e.paymentMandateId !== undefined ? {paymentMandateId: e.paymentMandateId} : {}),
    ...(e.toolName !== undefined ? {toolName: e.toolName} : {}),
    lineItems: e.lineItems.map(LINE_ITEM.toProto),
    amountCents: centsToProto(e.amountCents, 'entry.amount_cents'),
    currency: e.currency,
    ...(e.paymentMethod ? {paymentMethod: savedCardToProto(e.paymentMethod)} : {}),
    ...(e.proofHash !== undefined ? {proofHash: e.proofHash} : {}),
    ...(e.createdAt !== undefined ? {createdAt: instantToProto(e.createdAt, 'entry.created_at')} : {}),
    ...(e.updatedAt !== undefined ? {updatedAt: instantToProto(e.updatedAt, 'entry.updated_at')} : {}),
  };
}

/** Converts a proto `IdentityHistory` to a `BuyerHistoryResult`. */
export function historyFromProto(p: ProtoIdentityHistory, field = 'history'): BuyerHistoryResult {
  return {
    buyerId: p.buyerId,
    ...(p.summary
      ? {
          summary: {
            checkoutCount: p.summary.checkoutCount,
            totalSpentCents: centsFromProto(p.summary.totalSpentCents, `${field}.summary.total_spent_cents`),
            ...(p.summary.currency !== undefined ? {currency: p.summary.currency} : {}),
          },
        }
      : {}),
    history: p.history.map((e, i) => historyEntryFromProto(e, `${field}.history[${i}]`)),
  };
}

/** Converts a `BuyerHistoryResult` to a proto `IdentityHistory` init shape. */
export function historyToProto(h: BuyerHistoryResult): MessageInitShape<typeof IdentityHistorySchema> {
  return {
    buyerId: h.buyerId,
    ...(h.summary
      ? {
          summary: {
            checkoutCount: h.summary.checkoutCount,
            totalSpentCents: centsToProto(h.summary.totalSpentCents, 'history.summary.total_spent_cents'),
            ...(h.summary.currency !== undefined ? {currency: h.summary.currency} : {}),
          },
        }
      : {}),
    history: h.history.map(historyEntryToProto),
  };
}

/** Converts a `ListBuyerIdentitiesQuery` to a proto `ListIdentitiesRequest` init shape. */
export function listIdentitiesToProto(query?: ListBuyerIdentitiesQuery): MessageInitShape<typeof ListIdentitiesRequestSchema> {
  return {
    ...(query?.customerId ? {customerId: query.customerId} : {}),
    ...(query?.sort !== undefined ? {sort: buyerIdentitiesSortCodec.toProto(query.sort, 'sort')} : {}),
    ...(query?.limit !== undefined ? {limit: query.limit} : {}),
  };
}

/** Reads a `ListBuyerIdentitiesQuery` from a proto `ListIdentitiesRequest`. */
export function listIdentitiesFromProto(p: ProtoListIdentitiesRequest): ListBuyerIdentitiesQuery {
  return {
    ...(p.customerId !== undefined ? {customerId: p.customerId} : {}),
    ...(p.sort !== undefined ? {sort: buyerIdentitiesSortCodec.fromProto(p.sort, 'sort')} : {}),
    ...(p.limit !== undefined ? {limit: p.limit} : {}),
  };
}

/** Converts an `UpdateBuyerIdentityInput` to a proto `UpdateIdentityRequest` init shape. */
export function updateIdentityToProto(buyerId: string, patch: UpdateBuyerIdentityInput): MessageInitShape<typeof UpdateIdentityRequestSchema> {
  return {
    buyerId,
    ...(patch.customerId !== undefined ? {customerId: patch.customerId} : {}),
    ...(patch.defaultCardId !== undefined ? {defaultCardId: patch.defaultCardId} : {}),
    ...(patch.metadata !== undefined ? {metadata: jsonObject(patch.metadata, 'metadata')} : {}),
  };
}

/** Reads an `UpdateBuyerIdentityInput` from a proto `UpdateIdentityRequest`. */
export function updateIdentityFromProto(p: ProtoUpdateIdentityRequest): UpdateBuyerIdentityInput {
  return {
    ...(p.customerId !== undefined ? {customerId: p.customerId} : {}),
    ...(p.defaultCardId !== undefined ? {defaultCardId: p.defaultCardId} : {}),
    ...(p.metadata !== undefined ? {metadata: p.metadata as Record<string, JsonValue>} : {}),
  };
}

/** Converts a `ListBuyerHistoryQuery` to a proto `GetIdentityHistoryRequest` init shape. */
export function historyQueryToProto(buyerId: string, query?: ListBuyerHistoryQuery): MessageInitShape<typeof GetIdentityHistoryRequestSchema> {
  return {
    buyerId,
    ...(query?.status !== undefined ? {status: buyerCheckoutStatusCodec.toProto(query.status, 'status')} : {}),
    ...(query?.limit !== undefined ? {limit: query.limit} : {}),
  };
}

/** Reads a `ListBuyerHistoryQuery` from a proto `GetIdentityHistoryRequest`. */
export function historyQueryFromProto(p: ProtoGetIdentityHistoryRequest): ListBuyerHistoryQuery {
  return {
    ...(p.status !== undefined ? {status: buyerCheckoutStatusCodec.fromProto(p.status, 'status')} : {}),
    ...(p.limit !== undefined ? {limit: p.limit} : {}),
  };
}

/** Converts a `VaultIdentityPaymentMethodInput` to a proto `VaultIdentityPaymentMethodRequest` init shape. */
export function vaultPaymentMethodToProto(
  buyerId: string,
  input: VaultIdentityPaymentMethodInput,
): MessageInitShape<typeof VaultIdentityPaymentMethodRequestSchema> {
  return {
    buyerId,
    source:
      input.source.case === 'fromCheckout'
        ? {case: 'fromCheckout', value: input.source.value}
        : input.source.case === 'fromToken'
          ? {case: 'fromToken', value: input.source.value}
          : {case: undefined, value: undefined},
  };
}

/** Reads a `VaultIdentityPaymentMethodInput` from a proto `VaultIdentityPaymentMethodRequest`. */
export function vaultPaymentMethodFromProto(
  p: Pick<ProtoVaultIdentityPaymentMethodRequest, 'source'>,
): VaultIdentityPaymentMethodInput {
  switch (p.source.case) {
    case 'fromCheckout': {
      const v = p.source.value;
      return {
        source: {
          case: 'fromCheckout',
          value: {
            checkoutId: v.checkoutId,
            ...(v.label !== undefined ? {label: v.label} : {}),
            ...(v.isDefault !== undefined ? {isDefault: v.isDefault} : {}),
            ...(v.autoChargeAllowed !== undefined ? {autoChargeAllowed: v.autoChargeAllowed} : {}),
          },
        },
      };
    }
    case 'fromToken': {
      const v = p.source.value;
      return {
        source: {
          case: 'fromToken',
          value: {
            paymentMethodToken: v.paymentMethodToken,
            cardFingerprint: v.cardFingerprint,
            brand: v.brand,
            last4: v.last4,
            expMonth: v.expMonth,
            expYear: v.expYear,
            ...(v.label !== undefined ? {label: v.label} : {}),
            ...(v.isDefault !== undefined ? {isDefault: v.isDefault} : {}),
            ...(v.autoChargeAllowed !== undefined ? {autoChargeAllowed: v.autoChargeAllowed} : {}),
          },
        },
      };
    }
    default:
      return {source: {case: undefined}};
  }
}

/**
 * The buyer identities of one merchant: a pairwise `buyerId`, the merchant's own `customerId`, saved card summaries
 * and the checkout history. It holds no name, email, address or card number. The merchant receives it as
 * `lane.identities`, and never constructs or implements it.
 *
 * `get` and `getByCustomerId` answer `null`, and a list answers `[]`, when nothing matches, never `undefined`. Each
 * method trims `buyerId` and `customerId` before it compares them.
 */
export interface LaneIdentities {
  /** Answers the identity of `buyerId`, or `null` when there is none. */
  get(buyerId: string): Promise<BuyerIdentity | null>;
  /** Answers the identity linked to the merchant's `customerId`, or `null` when there is none or the id is blank. */
  getByCustomerId(customerId: string): Promise<BuyerIdentity | null>;
  /**
   * Answers the identities that match `query`, sorted by `query.sort` (`last_seen` when absent) and cut to
   * `query.limit`. Answers `[]` when none match.
   */
  list(query?: ListBuyerIdentitiesQuery): Promise<BuyerIdentity[]>;
  /** Applies `patch` to the identity of `buyerId` and answers the result. Throws when the identity does not exist. */
  update(buyerId: string, patch: UpdateBuyerIdentityInput): Promise<BuyerIdentity>;
  /**
   * Answers the buyer's checkout history, newest first, filtered by `query.status` and cut to `query.limit`, with a
   * summary of the count and the spend. The history is `[]` for a buyer with no checkout.
   */
  history(buyerId: string, query?: ListBuyerHistoryQuery): Promise<BuyerHistoryResult>;
  /** Answers the card summaries saved for `buyerId`, or `[]`. A summary holds no card number. */
  listPaymentMethods(buyerId: string): Promise<SavedCard[]>;
  /**
   * Saves a card for `buyerId` through the processor's vault and answers its summary.
   */
  vaultPaymentMethod(buyerId: string, input: VaultIdentityPaymentMethodInput): Promise<SavedCard>;
}

/**
 * `LaneIdentities` over Lane's hosted identities: each read and write is one `IdentityService` call (`GetIdentity`,
 * `ListIdentities`, …) over `transport`, the channel to the processor. `lane.identities` of the thin client and Lane's
 * managed store answer it. A refusal or a failed request throws `LaneManagedApiError`; `get` answers `null` for
 * `not_found`.
 */
export class HttpIdentities implements LaneIdentities {
  readonly #lane: ProcessorClients['identity'];

  constructor(transport: Transport) {
    this.#lane = processorClients(transport).identity;
  }

  async get(buyerId: string): Promise<BuyerIdentity | null> {
    try {
      return identityFromProto(answerOf((await this.#lane.getIdentity({buyerId})).outcome).value);
    } catch (err) {
      if (err instanceof LaneManagedApiError && err.code === 'not_found') return null;
      throw err;
    }
  }

  async getByCustomerId(customerId: string): Promise<BuyerIdentity | null> {
    const trimmed = customerId.trim();
    if (!trimmed) return null;
    const matches = await this.list({customerId: trimmed, limit: 1});
    return matches[0] ?? null;
  }

  async list(query?: ListBuyerIdentitiesQuery): Promise<BuyerIdentity[]> {
    const res = await this.#lane.listIdentities(listIdentitiesToProto(query));
    return answerOf(res.outcome).value.identities.map((i, idx) => identityFromProto(i, `identities[${idx}]`));
  }

  async update(buyerId: string, patch: UpdateBuyerIdentityInput): Promise<BuyerIdentity> {
    return identityFromProto(answerOf((await this.#lane.updateIdentity(updateIdentityToProto(buyerId, patch))).outcome).value);
  }

  async history(buyerId: string, query?: ListBuyerHistoryQuery): Promise<BuyerHistoryResult> {
    return historyFromProto(answerOf((await this.#lane.getIdentityHistory(historyQueryToProto(buyerId, query))).outcome).value);
  }

  async listPaymentMethods(buyerId: string): Promise<SavedCard[]> {
    return answerOf((await this.#lane.listIdentityPaymentMethods({buyerId})).outcome).value.paymentMethods.map(savedCardFromProto);
  }

  async vaultPaymentMethod(buyerId: string, input: VaultIdentityPaymentMethodInput): Promise<SavedCard> {
    const {paymentMethod} = answerOf((await this.#lane.vaultIdentityPaymentMethod(vaultPaymentMethodToProto(buyerId, input))).outcome).value;
    if (!paymentMethod) throw noOutcome();
    return savedCardFromProto(paymentMethod);
  }
}
