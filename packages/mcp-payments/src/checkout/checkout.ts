/**
 * @file `Checkout`, `CheckoutData`, `AuthorizationSummary`, `CheckoutSession`, derived checkout accessors, and
 * explicit protobuf conversions (`Checkout.fromProto`/`toProto`, `authorizationOf`/`authorizationToProto`).
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {
  Checkout as ProtoCheckout,
  CheckoutSchema,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import type {AuthorizationSummary as ProtoAuthorizationSummary, AuthorizationSummarySchema} from '@getonlane/mcp-payments-proto/processor/v1';
import type {CURRENCY} from '../definitions.js';
import {instantFromUnixSeconds, type Instant} from '../lib/instant.js';
import {
  centsFromProto,
  centsToProto,
  checkoutStateCodec,
  instantFromProto,
  instantToProto,
  type CheckoutSessionStatus,
  type CheckoutState,
  type SubscriptionStatus,
} from '../lib/proto.js';
import {decodeCartMandateJws, type CartMandate} from '../mandates/cart-mandate.js';
import {DeliveryAttestationMandate} from '../mandates/receipts.js';

/**
 * The authorization window of a checkout at the time of the answer, in integer cents. Admission is synchronous, so
 * the call recorded or refused the charge. Settlement is asynchronous, so `capturedCents` can grow later. While the
 * window is live, `remainingCents` is `budgetCents - recordedCents` and never below 0. A repeated idempotency key
 * answers the state at the time of the repeat.
 */
export type AuthorizationSummary = {
  /** The budget ceiling of the live payment mandate. */
  budgetCents: number;
  /** The total of the billing events recorded so far, this one included. */
  recordedCents: number;
  /** What the budget still admits. */
  remainingCents: number;
  /** What the processor captured on the payment method so far. */
  capturedCents: number;
  /** The current expected total of the checkout, or `null` when the processor reports none. */
  expectedTotalCents: number | null;
  /** The expiry of the live payment mandate. A charge at or after it answers `reauthorization_required`. */
  expiresAt: Instant;
};

/** Answers the summary of a proto `AuthorizationSummary`, or `null` when the answer carries none. */
export function authorizationOf(p: ProtoAuthorizationSummary | undefined, field = 'authorization'): AuthorizationSummary | null {
  if (!p) return null;
  return {
    budgetCents: centsFromProto(p.budgetCents, `${field}.budget_cents`),
    recordedCents: centsFromProto(p.recordedCents, `${field}.recorded_cents`),
    remainingCents: centsFromProto(p.remainingCents, `${field}.remaining_cents`),
    capturedCents: centsFromProto(p.capturedCents, `${field}.captured_cents`),
    expectedTotalCents:
      p.expectedTotalCents !== undefined ? centsFromProto(p.expectedTotalCents, `${field}.expected_total_cents`) : null,
    expiresAt: instantFromProto(p.expiresAt, `${field}.expires_at`),
  };
}

/** Converts a summary to the proto `AuthorizationSummary` init shape. */
export function authorizationToProto(a: AuthorizationSummary): MessageInitShape<typeof AuthorizationSummarySchema> {
  return {
    budgetCents: centsToProto(a.budgetCents, 'authorization.budget_cents'),
    recordedCents: centsToProto(a.recordedCents, 'authorization.recorded_cents'),
    remainingCents: centsToProto(a.remainingCents, 'authorization.remaining_cents'),
    capturedCents: centsToProto(a.capturedCents, 'authorization.captured_cents'),
    ...(a.expectedTotalCents !== null
      ? {expectedTotalCents: centsToProto(a.expectedTotalCents, 'authorization.expected_total_cents')}
      : {}),
    expiresAt: instantToProto(a.expiresAt, 'authorization.expires_at'),
  };
}

/** A recurring cart line item that the processor bills each period. It outlives the close of its checkout. */
export type SessionSubscription = {
  line_item_id: string;
  status: SubscriptionStatus;
  /** The end of the last period the processor billed. */
  paid_through?: Instant;
};

/** The processor's checkout session, the one object the merchant reads over the wire. */
export type CheckoutSession = {
  checkout_id: string;
  status: CheckoutSessionStatus;
  amount_cents: number;
  currency: typeof CURRENCY;
  charge_count: number;
  approval_url?: string;
  buyer_id?: string;
  payment_mandate_jws?: string;
  payment_receipt_jws?: string;
  subscriptions?: readonly SessionSubscription[];
  /** The wallet URL of the checkout, the Connect base URL of `mcp_payments.wallet.v1.CheckoutService`. */
  checkout_url?: string;
  /** The rejection receipt that the processor signed when the wallet declined. */
  rejection_receipt_jws?: string;
  /** The admission state of the authorization window, while the checkout is authorized. */
  authorization?: AuthorizationSummary;
};

/** What the authorization of a checkout recorded. `paymentMandateId` is the `jti` of the open payment mandate. */
export type Authorization = {
  paymentMandateId: string;
  paymentId?: string;
  processorClientId: string;
  at: Instant;
};

/** The delivery of a closed checkout, as the compact JWS of its delivery attestation. */
export type CheckoutDelivery = {attestationJws: string};

/**
 * The data fields of one checkout, with no derived value. `version` is 1 at creation and grows by one with each
 * state change. `updatedAt` is the time of the last change.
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
  /** The merchant-set id of the quote that `freeze` froze for this checkout. It never changes. */
  quoteId: string;
  authorization?: Authorization;
  order?: {orderId: string; confirmationJws: string; settlementReceiptJws?: string; taxCents?: number; chargedTotalCents?: number};
  delivery?: CheckoutDelivery;
  clientResource?: string;
};

/** Decodes the cart mandate of a checkout without a signature check. */
function checkoutCart(c: CheckoutData): CartMandate {
  return decodeCartMandateJws(c.cartMandateJws);
}

function deliveryProofHash(c: CheckoutData): string | null {
  return c.delivery ? DeliveryAttestationMandate.fromJws(c.delivery.attestationJws).proof_hash : null;
}

/**
 * One checkout as a merchant receives it. Beside its data fields, it has three read-only fields that the SDK derives
 * from them, `cart`, `expiresAt` and `proofHash`. `JSON.stringify` and a spread copy only the data fields. Reading
 * `cart` or `expiresAt` throws `RangeError` for a cart line price that its class refuses.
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
  /** The merchant-set id of the quote that `freeze` froze for this checkout. It never changes. */
  declare readonly quoteId: string;
  declare readonly authorization?: Authorization;
  declare readonly order?: {orderId: string; confirmationJws: string; settlementReceiptJws?: string; taxCents?: number; chargedTotalCents?: number};
  declare readonly delivery?: CheckoutDelivery;
  declare readonly clientResource?: string;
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
      quoteId: this.quoteId,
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
              ...(this.order.taxCents !== undefined ? {taxCents: centsToProto(this.order.taxCents, 'order.tax_cents')} : {}),
              ...(this.order.chargedTotalCents !== undefined
                ? {chargedTotalCents: centsToProto(this.order.chargedTotalCents, 'order.charged_total_cents')}
                : {}),
            },
          }
        : {}),
      ...(this.delivery ? {delivery: {attestationJws: this.delivery.attestationJws}} : {}),
      ...(this.clientResource ? {clientResource: this.clientResource} : {}),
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
      quoteId: p.quoteId,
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
              ...(p.order.taxCents !== undefined ? {taxCents: centsFromProto(p.order.taxCents, 'order.tax_cents')} : {}),
              ...(p.order.chargedTotalCents !== undefined
                ? {chargedTotalCents: centsFromProto(p.order.chargedTotalCents, 'order.charged_total_cents')}
                : {}),
            },
          }
        : {}),
      ...(p.delivery ? {delivery: {attestationJws: p.delivery.attestationJws}} : {}),
      ...(p.clientResource ? {clientResource: p.clientResource} : {}),
    });
  }
}
