/**
 * @file Checkout handoff payloads, `StartBillingSessionOptions`, and protobuf-to-SDK field mappers for
 * `PaymentRequired`, `PaymentAuthorized`, `CheckoutSession`, `BuyerInfo`, `SessionSubscription`, and
 * `RequirePaymentRequest`.
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {
  BuyerInfo as ProtoBuyerInfo,
  BuyerInfoSchema,
  CheckoutSession as ProtoCheckoutSession,
  CheckoutSessionSchema,
  PaymentAuthorized as ProtoPaymentAuthorized,
  PaymentAuthorizedSchema,
  PaymentMethodOption as ProtoPaymentMethodOption,
  PaymentMethodOptionSchema,
  PaymentRequired as ProtoPaymentRequired,
  PaymentRequiredSchema,
  PostalAddress as ProtoPostalAddress,
  PostalAddressSchema,
  RequirePaymentRequestSchema,
  SessionSubscription as ProtoSessionSubscription,
  SessionSubscriptionSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {DiscountPrice, LINE_ITEM, type LineItem, type LineItemPrice} from '../line-items/prices.js';
import {
  assertLineItemPrice,
  isDiscountLineItem,
  itemRef,
  lineFields,
  type DiscountLineItem,
  type LineItemDefinition,
  type LineItemDefinitionInput,
  type LineItemInput,
} from '../line-items/line-items.js';
import {CURRENCY, HandoffStatus} from '../definitions.js';
import type {BuyerInfo, PostalAddress} from '../lib/buyer-fields.js';
import type {JsonExtensions} from '../lib/json.js';
import {
  WireError,
  buyerFieldCodec,
  centsFromProto,
  centsToProto,
  checkoutSessionStatusCodec,
  instantFromProto,
  instantToProto,
  jsonObject,
  paymentMethodRailCodec,
  savePaymentMethodCodec,
  subscriptionStatusCodec,
  vaultedCardChargeModeCodec,
  type BuyerField,
  type PaymentMethodRail,
  type SavePaymentMethodMode,
  type SignedMandate,
  type VaultedCardChargeMode,
} from '../lib/proto.js';
import {signedMandatesToProto} from '../signer/signing-hook.js';
import {Checkout, type CheckoutData, type CheckoutSession, type SessionSubscription} from './checkout.js';
import {callerToProto, type CallerIdentity} from './identities.js';
import {savedCardFromProto, savedCardFromWire, savedCardToProto, savedCardToWire, type SavedCard, type WireSavedCard} from './payment-methods.js';

/**
 * One way the buyer can approve a checkout, in wire form: the approval tool of a wallet of the provider registry
 * with the checkout id, the hosted card form of the processor at `approval_url`, or the buyer's saved cards.
 */
export type SupportedPaymentMethodDescriptor =
  | {
      method: 'wallet';
      name: string;
      description: string;
      tool: string;
      arguments: {
        checkout_id: string;
      };
    }
  | {
      method: 'hosted_card';
      name: string;
      description: string;
      approval_url: string;
      save_card_option: SavePaymentMethodMode;
    }
  | {
      method: 'vaulted_card';
      name: string;
      description: string;
      cards: readonly WireSavedCard[];
      approval_url?: string;
    };

/**
 * The `payment_required` body that the merchant returns to the agent, in wire form. `maximum_total_cents` and
 * `predicted_budget_cents` are in integer cents, `arguments` holds the arguments of the paid tool call, and
 * `next_step` is a plain-text instruction for the agent.
 */
export type CheckoutHandoffPayload = {
  status: typeof HandoffStatus.PaymentRequired;
  merchant_mcp_url: string;
  tool: string;
  checkout_id: string;
  /** Authoritative list of buyer-facing line item snapshots included in this checkout (omitted for budget-only checkouts). */
  line_items?: readonly LineItem[];
  maximum_total_cents: number;
  /** Predicted spend derived from `line_items` or explicit budget. */
  predicted_budget_cents: number;
  /** Optional buyer-facing summary of this checkout. */
  description?: string;
  currency: typeof CURRENCY;
  arguments: unknown;
  /** Buyer fields the signed CartMandate requests; the wallet discloses them on `OpenPaymentMandate.buyer`. */
  requested_buyer_fields?: readonly BuyerField[];
  accepted_processors: Array<{
    processor_client_id: string;
    name?: string;
  }>;
  supported_payment_methods: SupportedPaymentMethodDescriptor[];
  next_step: string;
};

/** The handoff that Lane answers: the tool arguments never leave the merchant, and the client adds them back. */
export type PaymentRequiredPayload = Omit<CheckoutHandoffPayload, 'arguments'>;

/**
 * The options of `startBillingSession`. `sessionId` names the billing session of this caller. Optionally pass `tool`
 * and `args` to bind the checkout to one tool contract and argument hash (the client sends only the hash of `args`),
 * or omit them so multiple tools can bill one billing session. Supply line items via `price` (with optional
 * `lineItemId`/`item`), via `lineItems`, via the `BillingSession` of `sessionId`, OR omit line items entirely and pass
 * `budgetCents` for a budget-only checkout. Every amount is in integer cents, and `expiresInSeconds` is the lifetime
 * of the cart mandate in seconds.
 */
export type StartBillingSessionOptions<Args = unknown> = {
  /** Optional tool name bound on the checkout with its registered contract hash. */
  tool?: string;
  /** Optional tool arguments whose SHA-256 hash is bound on the checkout; they never leave the merchant. */
  args?: Args;
  /** Optional explicit MCP resource URL for multi-resource servers; MUST be listed in `merchant.resources`. */
  resource?: URL;
  lineItemId?: string;
  item?: string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem;
  lineItems?: readonly LineItemInput[];
  /**
   * Explicit budget ceiling in integer cents. Required (`>= 1`) for budget-only checkouts without `lineItems`,
   * `price`, or `BillingSession` lines; when combined with line items, sets `maximum_total_cents` (`>= predicted` line total).
   */
  budgetCents?: number;
  /**
   * Optional initial predicted total in integer cents for a budget-only checkout (`0 <= predictedBudgetCents <= budgetCents`).
   * Defaults to `budgetCents` when omitted. Checkouts with line items compute `predicted_budget_cents` from their line items.
   */
  predictedBudgetCents?: number;
  /** Optional buyer-facing summary for this checkout. */
  description?: string;
  /**
   * Merchant-set billing session id, required. With the caller it names the one checkout of this purchase: the first
   * call freezes the billing session for a new checkout, and a call with the same id answers that checkout. The lines
   * come from the `BillingSession` of this id or from `price` / `lineItems`, never both. A changed session needs a new
   * `sessionId`.
   */
  sessionId: string;
  quantity?: number;
  requiredBuyerFields?: readonly BuyerField[];
  /** The price of the one line of a call that names no `lineItems` and no `BillingSession` lines. */
  price?: LineItemPrice;
  expiresInSeconds?: number;
  paymentMethods?: readonly PaymentMethodRail[];
  /**
   * The merchant's own opaque id for the user; never an email or other personal data. The first authorized purchase
   * binds it to the buyer of the approving wallet, and Lane refuses a later purchase that another buyer approves with
   * `ap2_buyer_identity_mismatch`. Only `identities.update` moves the binding.
   */
  customerId?: string;
  savePaymentMethod?: SavePaymentMethodMode;
  paymentMethod?: {
    cardId?: string;
    mode?: VaultedCardChargeMode;
  };
  savedCards?: readonly SavedCard[];
  extensions?: JsonExtensions;
  sessionExtensions?: JsonExtensions;
  /**
   * True for a new purchase on a billing session whose checkout is closed or cancelled, or can no longer be approved:
   * Lane opens a new checkout, which needs a new approval. Without it, Lane refuses such a session with
   * `ap2_checkout_closed`.
   */
  reopenClosedSession?: boolean;
};

/**
 * One `startBillingSession` call as Lane receives it on `RequirePayment`: the hash of the arguments, never their
 * values, the contract hash that `registerTools` recorded for the tool, and the buyer id of a wire request that names
 * one.
 */
export type StartBillingSessionCall = Omit<StartBillingSessionOptions<never>, 'args' | 'tool' | 'reopenClosedSession'> & {
  tool: string;
  caller: CallerIdentity;
  argsHash: string;
  contractHash?: string;
  buyerId?: string;
  clientSigning?: boolean;
  signedMandates?: readonly SignedMandate[];
};

const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const currency = (value: string, field: string): typeof CURRENCY => {
  if (value !== CURRENCY) throw new WireError(`${field} must be ${CURRENCY}; got ${value}`);
  return CURRENCY;
};

/** Converts a `SessionSubscription` to a proto `SessionSubscription` init shape. */
export const subscriptionFields = (s: SessionSubscription): MessageInitShape<typeof SessionSubscriptionSchema> => ({
  lineItemId: s.line_item_id,
  status: subscriptionStatusCodec.toProto(s.status, 'subscription.status'),
  ...(s.paid_through !== undefined ? {paidThrough: instantToProto(s.paid_through, 'subscription.paid_through')} : {}),
});

/** Reads a `SessionSubscription` from a proto `SessionSubscription`. */
export const subscriptionOf = (s: ProtoSessionSubscription, field = 'subscription'): SessionSubscription =>
  defined({
    line_item_id: s.lineItemId,
    status: subscriptionStatusCodec.fromProto(s.status, `${field}.status`),
    paid_through: s.paidThrough ? instantFromProto(s.paidThrough, `${field}.paid_through`) : undefined,
  });

/** Converts a `CheckoutSession` to a proto `CheckoutSession` init shape. */
export function sessionFields(s: CheckoutSession): MessageInitShape<typeof CheckoutSessionSchema> {
  return {
    checkoutId: s.checkout_id,
    status: checkoutSessionStatusCodec.toProto(s.status, 'session.status'),
    amountCents: centsToProto(s.amount_cents, 'session.amount_cents'),
    currency: s.currency,
    chargeCount: s.charge_count,
    ...(s.approval_url !== undefined ? {approvalUrl: s.approval_url} : {}),
    ...(s.buyer_id !== undefined ? {buyerId: s.buyer_id} : {}),
    ...(s.payment_method !== undefined ? {paymentMethod: savedCardToProto(savedCardFromWire(s.payment_method))} : {}),
    ...(s.payment_mandate_jws !== undefined ? {paymentMandateJws: s.payment_mandate_jws} : {}),
    ...(s.payment_receipt_jws !== undefined ? {paymentReceiptJws: s.payment_receipt_jws} : {}),
    subscriptions: (s.subscriptions ?? []).map(subscriptionFields),
  };
}

/** Reads a `CheckoutSession` from a proto `CheckoutSession`. An empty subscription list stays absent. */
export function sessionOf(s: ProtoCheckoutSession, field = 'session'): CheckoutSession {
  return defined({
    checkout_id: s.checkoutId,
    status: checkoutSessionStatusCodec.fromProto(s.status, `${field}.status`),
    amount_cents: centsFromProto(s.amountCents, `${field}.amount_cents`),
    currency: currency(s.currency, `${field}.currency`),
    charge_count: s.chargeCount,
    approval_url: s.approvalUrl,
    buyer_id: s.buyerId,
    payment_method: s.paymentMethod && savedCardToWire(savedCardFromProto(s.paymentMethod)),
    payment_mandate_jws: s.paymentMandateJws,
    payment_receipt_jws: s.paymentReceiptJws,
    subscriptions: s.subscriptions.length > 0 ? s.subscriptions.map((sub, i) => subscriptionOf(sub, `${field}.subscriptions[${i}]`)) : undefined,
  });
}

/** Converts a `SupportedPaymentMethodDescriptor` to a proto `PaymentMethodOption` init shape. */
export function methodFields(m: SupportedPaymentMethodDescriptor): MessageInitShape<typeof PaymentMethodOptionSchema> {
  switch (m.method) {
    case 'wallet':
      return {method: {case: 'wallet', value: {name: m.name, description: m.description, tool: m.tool, arguments: {checkoutId: m.arguments.checkout_id}}}};
    case 'hosted_card':
      return {
        method: {
          case: 'hostedCard',
          value: {
            name: m.name,
            description: m.description,
            approvalUrl: m.approval_url,
            saveCardOption: savePaymentMethodCodec.toProto(m.save_card_option, 'hosted_card.save_card_option'),
          },
        },
      };
    case 'vaulted_card':
      return {
        method: {
          case: 'vaultedCard',
          value: {
            name: m.name,
            description: m.description,
            cards: m.cards.map((c) => savedCardToProto(savedCardFromWire(c))),
            ...(m.approval_url !== undefined ? {approvalUrl: m.approval_url} : {}),
          },
        },
      };
  }
}

/** Reads a `SupportedPaymentMethodDescriptor` from a proto `PaymentMethodOption`. */
export function methodOf(m: ProtoPaymentMethodOption, field: string): SupportedPaymentMethodDescriptor {
  switch (m.method.case) {
    case 'wallet': {
      const w = m.method.value;
      if (!w.arguments) throw new WireError(`${field}.wallet.arguments is required`);
      return {method: 'wallet', name: w.name, description: w.description, tool: w.tool, arguments: {checkout_id: w.arguments.checkoutId}};
    }
    case 'hostedCard': {
      const h = m.method.value;
      return {
        method: 'hosted_card',
        name: h.name,
        description: h.description,
        approval_url: h.approvalUrl,
        save_card_option: savePaymentMethodCodec.fromProto(h.saveCardOption, `${field}.hosted_card.save_card_option`),
      };
    }
    case 'vaultedCard': {
      const v = m.method.value;
      return defined({
        method: 'vaulted_card',
        name: v.name,
        description: v.description,
        cards: v.cards.map((c) => savedCardToWire(savedCardFromProto(c))),
        approval_url: v.approvalUrl,
      });
    }
    default:
      throw new WireError(`${field} needs exactly one of wallet, hosted_card and vaulted_card`);
  }
}

/** Converts a `PaymentRequiredPayload` (without tool arguments) to a proto `PaymentRequired` init shape. */
export function requiredFields(h: PaymentRequiredPayload): MessageInitShape<typeof PaymentRequiredSchema> {
  return {
    merchantMcpUrl: h.merchant_mcp_url,
    tool: h.tool,
    checkoutId: h.checkout_id,
    lineItems: (h.line_items ?? []).map(LINE_ITEM.toProto),
    maximumTotalCents: centsToProto(h.maximum_total_cents, 'maximum_total_cents'),
    predictedBudgetCents: centsToProto(h.predicted_budget_cents, 'predicted_budget_cents'),
    ...(h.description !== undefined ? {description: h.description} : {}),
    currency: h.currency,
    requestedBuyerFields: (h.requested_buyer_fields ?? []).map((f) => buyerFieldCodec.toProto(f, 'requested_buyer_fields')),
    acceptedProcessors: h.accepted_processors.map((p) => ({processorClientId: p.processor_client_id, ...(p.name !== undefined ? {name: p.name} : {})})),
    supportedPaymentMethods: h.supported_payment_methods.map(methodFields),
    nextStep: h.next_step,
  };
}

/** Reads a `PaymentRequiredPayload` from a proto `PaymentRequired`. An empty line or buyer field list stays absent. */
export function requiredOf(p: ProtoPaymentRequired): PaymentRequiredPayload {
  const maxTotal = centsFromProto(p.maximumTotalCents, 'maximum_total_cents');
  return defined({
    status: HandoffStatus.PaymentRequired,
    merchant_mcp_url: p.merchantMcpUrl,
    tool: p.tool,
    checkout_id: p.checkoutId,
    line_items: p.lineItems.length > 0 ? p.lineItems.map((l, i) => LINE_ITEM.fromProto(l, `line_items[${i}]`)) : undefined,
    maximum_total_cents: maxTotal,
    predicted_budget_cents: centsFromProto(p.predictedBudgetCents, 'predicted_budget_cents'),
    description: p.description,
    currency: currency(p.currency, 'currency'),
    requested_buyer_fields:
      p.requestedBuyerFields.length > 0 ? p.requestedBuyerFields.map((f, i) => buyerFieldCodec.fromProto(f, `requested_buyer_fields[${i}]`)) : undefined,
    accepted_processors: p.acceptedProcessors.map((a) => defined({processor_client_id: a.processorClientId, name: a.name})),
    supported_payment_methods: p.supportedPaymentMethods.map((m, i) => methodOf(m, `supported_payment_methods[${i}]`)),
    next_step: p.nextStep,
  });
}

const addressFields = (a: PostalAddress): MessageInitShape<typeof PostalAddressSchema> =>
  defined({
    recipient: a.recipient,
    line1: a.line1,
    line2: a.line2,
    city: a.city,
    region: a.region,
    postalCode: a.postalCode,
    country: a.country,
  });

const addressOf = (a: ProtoPostalAddress): PostalAddress =>
  defined({
    recipient: a.recipient,
    line1: a.line1,
    line2: a.line2,
    city: a.city,
    region: a.region,
    postalCode: a.postalCode,
    country: a.country,
  });

/** Converts disclosed buyer fields to a proto `BuyerInfo` init shape. */
export const buyerFields = ({shipping_address, billing_address, date_of_birth, email, phone, name}: BuyerInfo): MessageInitShape<typeof BuyerInfoSchema> =>
  defined({
    email,
    phone,
    name,
    shippingAddress: shipping_address && addressFields(shipping_address),
    billingAddress: billing_address && addressFields(billing_address),
    dateOfBirth: date_of_birth,
  });

/** Reads disclosed buyer fields from a proto `BuyerInfo`. */
export const buyerOf = ({shippingAddress, billingAddress, dateOfBirth, email, phone, name}: ProtoBuyerInfo): BuyerInfo =>
  defined({
    email,
    phone,
    name,
    shipping_address: shippingAddress && addressOf(shippingAddress),
    billing_address: billingAddress && addressOf(billingAddress),
    date_of_birth: dateOfBirth,
  });

/** The `authorized` answer of `RequirePayment` in local form. */
export type PaymentAuthorizedResult = {
  checkout: CheckoutData;
  session: CheckoutSession;
  lineItems: readonly LineItem[];
  buyer: BuyerInfo | null;
  customerId?: string;
};

/** Converts an authorized answer to a proto `PaymentAuthorized` init shape; a `null` buyer stays absent. */
export const authorizedFields = (a: PaymentAuthorizedResult): MessageInitShape<typeof PaymentAuthorizedSchema> => ({
  checkout: new Checkout(a.checkout).toProto(),
  session: sessionFields(a.session),
  lineItems: a.lineItems.map(LINE_ITEM.toProto),
  ...(a.buyer ? {buyer: buyerFields(a.buyer)} : {}),
  ...(a.customerId !== undefined ? {customerId: a.customerId} : {}),
});

/** Reads an authorized answer from a proto `PaymentAuthorized`; an absent buyer becomes `null`. */
export function authorizedOf(p: ProtoPaymentAuthorized): PaymentAuthorizedResult & {checkout: Checkout} {
  if (!p.checkout || !p.session) throw new WireError('authorized needs a checkout and a session');
  return defined({
    checkout: Checkout.fromProto(p.checkout, 'checkout'),
    session: sessionOf(p.session, 'session'),
    lineItems: p.lineItems.map((l, i) => LINE_ITEM.fromProto(l, `line_items[${i}]`)),
    buyer: p.buyer ? buyerOf(p.buyer) : null,
    customerId: p.customerId,
  });
}

/**
 * Converts one `startBillingSession` call for `sessionId` to a proto `RequirePaymentRequest` init shape. The resource
 * URL becomes text, an inline item object runs through `defineLineItem`, and an absent option stays absent.
 */
export function startBillingSessionFields(
  sessionId: string,
  call: Omit<StartBillingSessionCall, 'sessionId'>,
): MessageInitShape<typeof RequirePaymentRequestSchema> {
  if (call.price !== undefined) {
    if (
      call.price instanceof DiscountPrice &&
      call.lineItemId === undefined &&
      typeof call.item !== 'string' &&
      !isDiscountLineItem(call.item)
    ) {
      throw new TypeError('DiscountPrice can only be attached to a DiscountLineItem');
    }
    assertLineItemPrice(call.item, call.price);
  }
  const ref = itemRef(call.lineItemId, call.item);
  return {
    cartId: sessionId,
    caller: callerToProto(call.caller),
    tool: call.tool,
    argsHash: call.argsHash,
    ...(call.resource !== undefined ? {resource: call.resource.href} : {}),
    ...(call.contractHash !== undefined ? {contractHash: call.contractHash} : {}),
    ...(ref?.case === 'lineItemId' ? {lineItemId: ref.value} : ref ? {item: ref.value} : {}),
    ...(call.quantity !== undefined ? {quantity: call.quantity} : {}),
    ...(call.price !== undefined ? {price: call.price.toProto()} : {}),
    ...(call.extensions ? {extensions: jsonObject(call.extensions, 'extensions')} : {}),
    lineItems: (call.lineItems ?? []).map(lineFields),
    ...(call.budgetCents !== undefined ? {budgetCents: centsToProto(call.budgetCents, 'budget_cents')} : {}),
    ...(call.predictedBudgetCents !== undefined
      ? {predictedBudgetCents: centsToProto(call.predictedBudgetCents, 'predicted_budget_cents')}
      : {}),
    ...(call.description !== undefined ? {description: call.description} : {}),
    ...(call.expiresInSeconds !== undefined ? {expiresInSeconds: call.expiresInSeconds} : {}),
    requiredBuyerFields: (call.requiredBuyerFields ?? []).map((f) => buyerFieldCodec.toProto(f, 'required_buyer_fields')),
    paymentMethods: (call.paymentMethods ?? []).map((m) => paymentMethodRailCodec.toProto(m, 'payment_methods')),
    ...(call.savePaymentMethod !== undefined
      ? {savePaymentMethod: savePaymentMethodCodec.toProto(call.savePaymentMethod, 'save_payment_method')}
      : {}),
    ...(call.paymentMethod !== undefined
      ? {
          paymentMethod: {
            ...(call.paymentMethod.cardId !== undefined ? {cardId: call.paymentMethod.cardId} : {}),
            ...(call.paymentMethod.mode !== undefined
              ? {mode: vaultedCardChargeModeCodec.toProto(call.paymentMethod.mode, 'payment_method.mode')}
              : {}),
          },
        }
      : {}),
    savedCards: (call.savedCards ?? []).map(savedCardToProto),
    ...(call.customerId !== undefined ? {customerId: call.customerId} : {}),
    ...(call.buyerId !== undefined ? {buyerId: call.buyerId} : {}),
    ...(call.sessionExtensions ? {cartExtensions: jsonObject(call.sessionExtensions, 'session_extensions')} : {}),
    ...(call.clientSigning ? {clientSigning: true} : {}),
    ...(call.signedMandates?.length ? {signedMandates: signedMandatesToProto(call.signedMandates)} : {}),
  };
}
