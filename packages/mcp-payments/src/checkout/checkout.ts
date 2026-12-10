/**
 * @file `Checkout`, `CheckoutData`, `AuthorizationSummary`, `CheckoutSession`, derived checkout accessors, and
 * explicit protobuf conversions (`Checkout.fromProto`/`toProto`, `authorizationOf`/`authorizationToProto`).
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {
  AuthorizationSummary as ProtoAuthorizationSummary,
  AuthorizationSummarySchema,
  CartSchema,
  ChargeReceiptSchema,
  Checkout as ProtoCheckout,
  CheckoutSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {Cart} from '../catalog/cart.js';
import type {CURRENCY} from '../definitions.js';
import {instantFromUnixSeconds, unixSecondsFromInstant, type Instant} from '../lib/instant.js';
import {
  CheckoutState,
  centsFromProto,
  centsToProto,
  checkoutStateCodec,
  instantFromProto,
  instantToProto,
  type CheckoutSessionStatus,
  type SubscriptionStatus,
} from '../lib/proto.js';
import {decodeCartMandateJws, type CartMandate} from '../mandates/cart-mandate.js';
import {ChargeReceipt, DeliveryAttestationMandate} from '../mandates/receipts.js';
import type {WireSavedCard} from './payment-methods.js';

/**
 * The admission state of the authorization window of a checkout at the time of the answer, in integer cents.
 * Admission is synchronous: the charge was recorded or refused in the call. Card work is asynchronous: the processor
 * holds and captures on its own clock, so `capturedCents` is what it captured at the time of the answer and can grow
 * later. While the window is live, `recordedCents` is `capturedCents` plus the recorded amount not yet captured,
 * `remainingCents` is `budgetCents - recordedCents` and never below 0, and the amount not yet captured is at most
 * `heldCents`. A repeat of an idempotency key answers the state at the time of the repeat.
 */
export type AuthorizationSummary = {
  /** The budget of the live payment mandate. */
  budgetCents: number;
  /** The total of the billing events recorded so far, including the one of this answer. */
  recordedCents: number;
  /** What the budget still admits. */
  remainingCents: number;
  /** What the processor captured on the card at the time of the answer. */
  capturedCents: number;
  /** What the processor holds and has not captured, or `null` when the processor does not track holds. */
  heldCents: number | null;
  /** The expiry of the live payment mandate. A charge at or after it answers `reauthorization_required`. */
  expiresAt: Instant;
  /** The expiry of the current hold, or `null` when the processor does not track holds or holds nothing. */
  holdExpiresAt: Instant | null;
};

/** Answers the summary of a proto `AuthorizationSummary`, or `null` when the answer carries none. */
export function authorizationOf(p: ProtoAuthorizationSummary | undefined, field = 'authorization'): AuthorizationSummary | null {
  if (!p) return null;
  return {
    budgetCents: centsFromProto(p.budgetCents, `${field}.budget_cents`),
    recordedCents: centsFromProto(p.recordedCents, `${field}.recorded_cents`),
    remainingCents: centsFromProto(p.remainingCents, `${field}.remaining_cents`),
    capturedCents: centsFromProto(p.capturedCents, `${field}.captured_cents`),
    heldCents: p.heldCents !== undefined ? centsFromProto(p.heldCents, `${field}.held_cents`) : null,
    expiresAt: instantFromProto(p.expiresAt, `${field}.expires_at`),
    holdExpiresAt: p.holdExpiresAt ? instantFromProto(p.holdExpiresAt, `${field}.hold_expires_at`) : null,
  };
}

/** Converts a summary to the proto `AuthorizationSummary` init shape. */
export function authorizationToProto(a: AuthorizationSummary): MessageInitShape<typeof AuthorizationSummarySchema> {
  return {
    budgetCents: centsToProto(a.budgetCents, 'authorization.budget_cents'),
    recordedCents: centsToProto(a.recordedCents, 'authorization.recorded_cents'),
    remainingCents: centsToProto(a.remainingCents, 'authorization.remaining_cents'),
    capturedCents: centsToProto(a.capturedCents, 'authorization.captured_cents'),
    ...(a.heldCents !== null ? {heldCents: centsToProto(a.heldCents, 'authorization.held_cents')} : {}),
    expiresAt: instantToProto(a.expiresAt, 'authorization.expires_at'),
    ...(a.holdExpiresAt !== null ? {holdExpiresAt: instantToProto(a.holdExpiresAt, 'authorization.hold_expires_at')} : {}),
  };
}

/** A recurring cart line that the processor bills each period; it outlives the close of its checkout. */
export type SessionSubscription = {
  product_id: string;
  status: SubscriptionStatus;
  /** The end of the last period the processor billed. */
  paid_through?: Instant;
};

/** The processor's checkout session: the one object the merchant reads over the wire. */
export type CheckoutSession = {
  checkout_id: string;
  status: CheckoutSessionStatus;
  amount_cents: number;
  currency: typeof CURRENCY;
  charge_count: number;
  approval_url?: string;
  buyer_id?: string;
  payment_method?: WireSavedCard;
  payment_mandate_jws?: string;
  payment_receipt_jws?: string;
  subscriptions?: readonly SessionSubscription[];
};

/**
 * What the authorization of a checkout recorded: the `jti` of the open payment mandate, the processor's payment id,
 * the processor's client id, and the time as an `Instant`.
 */
export type Authorization = {
  paymentMandateId: string;
  paymentId?: string;
  processorClientId: string;
  at: Instant;
};

/** The delivery of a closed checkout: the compact JWS of its delivery attestation. */
export type CheckoutDelivery = {attestationJws: string};

/**
 * The plain wire/data fields of one checkout, with no derived value. `version` is 1 at creation and grows by one
 * with each state change, and `updatedAt` is the `Instant` of the last one. `cartMandateJws` is the signed cart.
 */
export type CheckoutData = {
  checkoutId: string;
  version: number;
  state: CheckoutState;
  updatedAt: Instant;
  cartMandateJws: string;
  approval?: {url?: string};
  customerId?: string;
  buyerId?: string;
  /** The merchant-set cart id that `requirePayment` froze for this checkout; set at creation and never changed. */
  cartId: string;
  authorization?: Authorization;
  order?: {orderId: string; confirmationJws: string; settlementReceiptJws?: string};
  delivery?: CheckoutDelivery;
};

/** Decodes the cart mandate of a checkout without a signature check. */
export function checkoutCart(c: CheckoutData): CartMandate {
  return decodeCartMandateJws(c.cartMandateJws);
}

/** Answers the `exp` of the checkout's cart mandate as an `Instant`. */
export function checkoutExpiresAt(c: CheckoutData): Instant {
  return instantFromUnixSeconds(checkoutCart(c).exp);
}

/**
 * Answers the proof hash of the checkout's delivery attestation, decoded without a signature check, or `null` when the
 * checkout has no delivery.
 */
export function deliveryProofHash(c: CheckoutData): string | null {
  return c.delivery ? DeliveryAttestationMandate.fromJws(c.delivery.attestationJws).proof_hash : null;
}

/** Answers the message of a `store_conflict` refusal for a checkout that could not be stored. */
export const storeConflictMessage = (checkoutId: string): string => `checkout "${checkoutId}" could not be stored`;

/**
 * True when the checkout awaits approval, has an approval, and its cart mandate expires after `nowSec` (Unix
 * seconds).
 */
export function isAwaiting(c: CheckoutData, nowSec: number): boolean {
  return c.state === CheckoutState.AwaitingApproval && Boolean(c.approval) && unixSecondsFromInstant(checkoutExpiresAt(c)) > nowSec;
}

/**
 * One checkout as a merchant receives it: the data fields of the checkout, and three read-only fields that the
 * SDK derives from them. `cart` is the signed cart mandate, decoded once without a signature check; `expiresAt` is the
 * `exp` of that cart as an `Instant`; `proofHash` is the proof hash of the delivery attestation, or `null` before a
 * delivery. A derived field is not data: `JSON.stringify` and a spread copy only the data fields. Reading `cart` or
 * `expiresAt` throws `RangeError` for a cart line price that its class refuses.
 */
export class Checkout {
  declare readonly checkoutId: string;
  declare readonly version: number;
  declare readonly state: CheckoutState;
  declare readonly updatedAt: Instant;
  declare readonly cartMandateJws: string;
  declare readonly approval?: {url?: string};
  declare readonly customerId?: string;
  declare readonly buyerId?: string;
  /** The merchant-set cart id that `requirePayment` froze for this checkout; set at creation and never changed. */
  declare readonly cartId: string;
  declare readonly authorization?: Authorization;
  declare readonly order?: {orderId: string; confirmationJws: string; settlementReceiptJws?: string};
  declare readonly delivery?: CheckoutDelivery;
  #cart?: CartMandate;
  #proofHash?: string | null;

  constructor(record: CheckoutData) {
    Object.freeze(Object.assign(this, record));
  }

  /** The signed cart mandate of the checkout, decoded without a signature check. */
  get cart(): CartMandate {
    return (this.#cart ??= checkoutCart(this));
  }

  /** The `exp` of the cart mandate as an `Instant`. */
  get expiresAt(): Instant {
    return instantFromUnixSeconds(this.cart.exp);
  }

  /** The proof hash of the delivery attestation, decoded without a signature check, or `null` before a delivery. */
  get proofHash(): string | null {
    if (this.#proofHash === undefined) this.#proofHash = deliveryProofHash(this);
    return this.#proofHash;
  }

  /** @internal Converts the data fields of the checkout to the proto `Checkout`. */
  toProto(): MessageInitShape<typeof CheckoutSchema> {
    const a = this.authorization;
    return {
      checkoutId: this.checkoutId,
      version: this.version,
      state: checkoutStateCodec.toProto(this.state),
      updatedAt: instantToProto(this.updatedAt, 'checkout.updated_at'),
      cartMandateJws: this.cartMandateJws,
      ...(this.approval ? {approval: this.approval.url ? {url: this.approval.url} : {}} : {}),
      ...(this.customerId ? {customerId: this.customerId} : {}),
      ...(this.buyerId ? {buyerId: this.buyerId} : {}),
      cartId: this.cartId,
      ...(a
        ? {
            authorization: {
              paymentMandateId: a.paymentMandateId,
              ...(a.paymentId ? {paymentId: a.paymentId} : {}),
              processorClientId: a.processorClientId,
              authorizedAt: instantToProto(a.at, 'checkout.authorization.authorized_at'),
            },
          }
        : {}),
      ...(this.order
        ? {
            order: {
              orderId: this.order.orderId,
              confirmationJws: this.order.confirmationJws,
              ...(this.order.settlementReceiptJws ? {settlementReceiptJws: this.order.settlementReceiptJws} : {}),
            },
          }
        : {}),
      ...(this.delivery ? {delivery: {attestationJws: this.delivery.attestationJws}} : {}),
    };
  }

  /**
   * @internal Builds the checkout of a proto `Checkout`. Throws `WireError` for an unknown state and for a time that
   * is absent or not an exact millisecond.
   */
  static fromProto(p: ProtoCheckout, field = 'checkout'): Checkout {
    const a = p.authorization;
    return new Checkout({
      checkoutId: p.checkoutId,
      version: p.version,
      state: checkoutStateCodec.fromProto(p.state, `${field}.state`),
      updatedAt: instantFromProto(p.updatedAt, `${field}.updated_at`),
      cartMandateJws: p.cartMandateJws,
      ...(p.approval ? {approval: p.approval.url ? {url: p.approval.url} : {}} : {}),
      ...(p.customerId ? {customerId: p.customerId} : {}),
      ...(p.buyerId ? {buyerId: p.buyerId} : {}),
      cartId: p.cartId,
      ...(a
        ? {
            authorization: {
              paymentMandateId: a.paymentMandateId,
              ...(a.paymentId ? {paymentId: a.paymentId} : {}),
              processorClientId: a.processorClientId,
              at: instantFromProto(a.authorizedAt, `${field}.authorization.authorized_at`),
            },
          }
        : {}),
      ...(p.order
        ? {
            order: {
              orderId: p.order.orderId,
              confirmationJws: p.order.confirmationJws,
              ...(p.order.settlementReceiptJws ? {settlementReceiptJws: p.order.settlementReceiptJws} : {}),
            },
          }
        : {}),
      ...(p.delivery ? {delivery: {attestationJws: p.delivery.attestationJws}} : {}),
    });
  }
}

/** Converts a `Cart` and its `cartId` to the proto `Cart` init shape. */
export const cartToProto = (cart: Cart, cartId: string): MessageInitShape<typeof CartSchema> => cart.toProto(cartId);

/** Converts a `Checkout` or `CheckoutData` to the proto `Checkout` init shape. */
export const checkoutToProto = (checkout: Checkout | CheckoutData): MessageInitShape<typeof CheckoutSchema> =>
  (checkout instanceof Checkout ? checkout : new Checkout(checkout)).toProto();

/** Converts a proto `Checkout` to a `Checkout` instance. */
export const checkoutFromProto = (p: ProtoCheckout, field?: string): Checkout => Checkout.fromProto(p, field);

/** Converts a `ChargeReceipt` to the proto `ChargeReceipt` init shape. */
export const chargeReceiptToProto = (receipt: ChargeReceipt): MessageInitShape<typeof ChargeReceiptSchema> => receipt.toProto();
