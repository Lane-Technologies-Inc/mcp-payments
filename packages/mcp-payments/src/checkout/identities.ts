/**
 * @file The caller and buyer identities, and the `LaneIdentities` contract with its client over Lane's
 * `IdentityService`.
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {Transport} from '@connectrpc/connect';
import type {Actor, ActorSchema, Caller, CallerSchema} from '@getonlane/mcp-payments-proto/common/v1';
import type {
  GetIdentityHistoryRequestSchema,
  HistoryEntry as ProtoHistoryEntry,
  IdentityHistory as ProtoIdentityHistory,
  IdentityRecord as ProtoIdentityRecord,
  ListIdentitiesRequestSchema,
  UpdateIdentityRequestSchema,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {LINE_ITEM, type LineItem} from '../line-items/prices.js';
import {safeScheme} from '../lib/common.js';
import type {Instant} from '../lib/instant.js';
import type {JsonValue} from '../lib/json.js';
import {
  buyerCheckoutStatusCodec,
  buyerIdentitiesSortCodec,
  centsFromProto,
  instantFromProto,
  jsonObject,
  type BuyerCheckoutStatus,
  type BuyerIdentitiesSort,
} from '../lib/proto.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {PaymentReceiptMandate} from '../mandates/receipts.js';
import {LanePaymentsError, answerOf, processorClients, type ProcessorClients} from '../transport/connect.js';

/**
 * The caller that the merchant's own authentication middleware resolved, such as Auth0, Okta, Clerk, Stytch or a
 * custom OAuth 2.1 authorization server. The SDK never verifies access tokens, acts as an authorization server or
 * enforces scopes. It takes this value from `lane.as(caller)` or `resolveCaller`.
 *
 * `sub` is the end user, `token.sub`, and scopes carts and checkouts. `clientResource` is the canonical HTTPS resource
 * URL or CIMD URL of the calling agent, so Lane and the merchant can track which agent started each call and checkout.
 */
export type CallerIdentity = {
  sub: string;
  clientResource?: string;
};

/** Who a checkout call acts for: one end user, or the merchant itself. */
export type CheckoutActor = CallerIdentity | 'merchant';

/**
 * The merchant's function that answers the caller of a request context, at once or as a promise. `null` or
 * `undefined` means no caller is authenticated. `LanePaymentsConfig.resolveCaller` takes it, and a client of
 * `lane.fromContext(ctx)` calls it with `ctx` on its first operation.
 */
export type ResolveCaller<Ctx = unknown> = (
  ctx: Ctx,
) => CallerIdentity | null | undefined | Promise<CallerIdentity | null | undefined>;

/**
 * Answers the canonical `clientResource` URL, `undefined` when absent, or `null` when invalid. A valid URL is `https:`,
 * or `http:` on localhost, with no credentials or fragment.
 */
function normalizeClientResource(raw: unknown): string | undefined | null {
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
 * Answers a copy of `raw` with a canonical `clientResource`, or `null` when `sub` is blank or not a string, or when
 * `clientResource` is invalid. It does not trim `sub`.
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

const callerFromProto = (c: Caller | undefined): CallerIdentity | null => {
  if (!c) return null;
  return c.clientResource !== undefined && c.clientResource !== ''
    ? {sub: c.sub, clientResource: c.clientResource}
    : {sub: c.sub};
};

/** The conversion of a `CheckoutActor` to and from the proto `Actor`. */
export const ACTOR = {
  toProto: (a: CheckoutActor): MessageInitShape<typeof ActorSchema> =>
    a === 'merchant' ? {type: {case: 'merchant', value: {}}} : {type: {case: 'caller', value: callerToProto(a)}},
  /** An absent actor, or one with no member, answers `null`. */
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

/** One checkout in a buyer's history. `status` is the last recorded one, and `lineItems` are the signed cart lines. */
type BuyerHistoryEntry = {
  checkoutId: string;
  status: BuyerCheckoutStatus;
  orderId?: string;
  paymentId?: string;
  paymentMandateId?: string;
  toolName?: string;
  lineItems: LineItem[];
  amountCents: number;
  currency: string;
  proofHash?: string;
  createdAt?: Instant;
  updatedAt?: Instant;
};

/** The count and spend over all checkouts of a buyer. */
type BuyerHistorySummary = {
  checkoutCount: number;
  totalSpentCents: number;
  currency?: string;
};

/**
 * The answer of `LaneIdentities.history`. `history` is newest first, and `summary` covers all the checkouts of the
 * buyer. `totalSpentCents` leaves out cancelled checkouts, and `currency` is `USD` when the summary counts a checkout.
 */
export type BuyerHistoryResult = {
  buyerId: string;
  summary?: BuyerHistorySummary;
  history: BuyerHistoryEntry[];
};

/**
 * The input of `extractBuyerId`, the claims it reads from the verified open payment mandate and payment receipt.
 * Without `merchantOrigin`, it takes the origin of the first `aud` of the receipt.
 */
export type ExtractBuyerIdInput = {
  mandate?: Partial<Pick<OpenPaymentMandate, 'buyer_id' | 'iss' | 'sub' | 'cnf'>> | null;
  receipt?: Partial<Pick<PaymentReceiptMandate, 'buyer_id' | 'iss' | 'aud'>> | null;
  merchantOrigin?: URL;
};

/** One buyer of one merchant. It holds no name, email, address or card number. `metadata` is flat merchant data. */
export type BuyerIdentity = {
  buyerId: string;
  customerId?: string;
  metadata?: Record<string, JsonValue>;
  createdAt?: Instant;
  updatedAt?: Instant;
};

/**
 * The patch of `LaneIdentities.update`. The empty string clears `customerId`, and `metadata` merges into the stored
 * metadata. Linking a `customerId` removes it from another buyer that had it.
 */
export type UpdateBuyerIdentityInput = {
  customerId?: string;
  metadata?: Readonly<Record<string, JsonValue>>;
};

/** The query of `LaneIdentities.list`. `sort` is `last_seen` when absent. */
export type ListBuyerIdentitiesQuery = {
  customerId?: string;
  sort?: BuyerIdentitiesSort;
  limit?: number;
};

/** The query of `LaneIdentities.history`. */
export type ListBuyerHistoryQuery = {
  status?: BuyerCheckoutStatus;
  limit?: number;
};

function identityFromProto(p: ProtoIdentityRecord, field = 'identity'): BuyerIdentity {
  return {
    buyerId: p.buyerId,
    ...(p.customerId !== undefined ? {customerId: p.customerId} : {}),
    ...(p.metadata !== undefined ? {metadata: p.metadata as Record<string, JsonValue>} : {}),
    ...(p.createdAt ? {createdAt: instantFromProto(p.createdAt, `${field}.created_at`)} : {}),
    ...(p.updatedAt ? {updatedAt: instantFromProto(p.updatedAt, `${field}.updated_at`)} : {}),
  };
}

function historyEntryFromProto(p: ProtoHistoryEntry, field = 'entry'): BuyerHistoryEntry {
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
    ...(p.proofHash !== undefined ? {proofHash: p.proofHash} : {}),
    ...(p.createdAt ? {createdAt: instantFromProto(p.createdAt, `${field}.created_at`)} : {}),
    ...(p.updatedAt ? {updatedAt: instantFromProto(p.updatedAt, `${field}.updated_at`)} : {}),
  };
}

function historyFromProto(p: ProtoIdentityHistory, field = 'history'): BuyerHistoryResult {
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

function listIdentitiesToProto(query?: ListBuyerIdentitiesQuery): MessageInitShape<typeof ListIdentitiesRequestSchema> {
  return {
    ...(query?.customerId ? {customerId: query.customerId} : {}),
    ...(query?.sort !== undefined ? {sort: buyerIdentitiesSortCodec.toProto(query.sort, 'sort')} : {}),
    ...(query?.limit !== undefined ? {limit: query.limit} : {}),
  };
}

function updateIdentityToProto(buyerId: string, patch: UpdateBuyerIdentityInput): MessageInitShape<typeof UpdateIdentityRequestSchema> {
  return {
    buyerId,
    ...(patch.customerId !== undefined ? {customerId: patch.customerId} : {}),
    ...(patch.metadata !== undefined ? {metadata: jsonObject(patch.metadata, 'metadata')} : {}),
  };
}

function historyQueryToProto(buyerId: string, query?: ListBuyerHistoryQuery): MessageInitShape<typeof GetIdentityHistoryRequestSchema> {
  return {
    buyerId,
    ...(query?.status !== undefined ? {status: buyerCheckoutStatusCodec.toProto(query.status, 'status')} : {}),
    ...(query?.limit !== undefined ? {limit: query.limit} : {}),
  };
}

/**
 * The buyer identities of one merchant, with pairwise `buyerId`s, the merchant's own `customerId`s and checkout
 * history. It holds no name, email, address or card number. The merchant receives it as `lane.identities` and never
 * implements it.
 *
 * `get` and `getByCustomerId` answer `null`, and a list answers `[]`, when nothing matches. Each method trims `buyerId`
 * and `customerId` before it compares them.
 */
export interface LaneIdentities {
  /** Answers the identity of `buyerId`, or `null` when there is none. */
  get(buyerId: string): Promise<BuyerIdentity | null>;
  /** Answers the identity linked to the merchant's `customerId`, or `null` when there is none or the id is blank. */
  getByCustomerId(customerId: string): Promise<BuyerIdentity | null>;
  /** Answers the identities that match `query`, sorted by `query.sort` and cut to `query.limit`. */
  list(query?: ListBuyerIdentitiesQuery): Promise<BuyerIdentity[]>;
  /** Applies `patch` to the identity of `buyerId` and answers the result. Throws when the identity does not exist. */
  update(buyerId: string, patch: UpdateBuyerIdentityInput): Promise<BuyerIdentity>;
  /**
   * Answers the buyer's checkout history, newest first, filtered by `query.status` and cut to `query.limit`, with a
   * summary of the count and the spend.
   */
  history(buyerId: string, query?: ListBuyerHistoryQuery): Promise<BuyerHistoryResult>;
}

/**
 * `LaneIdentities` over `IdentityService`, with one call per method. A refusal or a failed request throws
 * `LanePaymentsError`, but `get` answers `null` for `not_found`.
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
      if (err instanceof LanePaymentsError && err.code === 'not_found') return null;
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

}
