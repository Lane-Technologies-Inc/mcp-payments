/**
 * @file Checkout handoff payloads, `FreezeOptions`, `CheckoutOptions`, `FrozenQuote`, and protobuf-to-SDK field
 * mappers for `ApprovalRequired`, `PaymentAuthorized`, `CheckoutSession`, `BuyerInfo`, `SessionSubscription`,
 * `FrozenQuote`, and `FreezeQuoteRequest`.
 */

import type {MessageInitShape} from '@bufbuild/protobuf';
import type {
  ApprovalRequired as ProtoApprovalRequired,
  ApprovalRequiredSchema,
  BuyerInfo as ProtoBuyerInfo,
  BuyerInfoSchema,
  FreezeQuoteRequestSchema,
  FrozenQuote as ProtoFrozenQuote,
  PaymentAuthorized as ProtoPaymentAuthorized,
  PaymentAuthorizedSchema,
  WalletMethod as ProtoWalletMethod,
  WalletMethodSchema,
  PostalAddress as ProtoPostalAddress,
  PostalAddressSchema,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import type {
  CheckoutSession as ProtoCheckoutSession,
  CheckoutSessionSchema,
  SessionSubscription as ProtoSessionSubscription,
  SessionSubscriptionSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {DiscountPrice, LINE_ITEM, priceOf, type LineItem, type LineItemPrice} from '../line-items/prices.js';
import {
  assertLineItemPrice,
  isDiscountLineItem,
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
  subscriptionStatusCodec,
  type BuyerField,
  type SignedMandate,
} from '../lib/proto.js';
import type {Instant} from '../lib/instant.js';
import type {PaymentMethod} from '../transport/providers.js';
import {signedMandatesToProto} from '../signer/signing-hook.js';
import {Checkout, authorizationOf, authorizationToProto, type AuthorizationSummary, type CheckoutData, type CheckoutSession, type SessionSubscription} from './checkout.js';
import {ACTOR, type CallerIdentity} from './identities.js';

/**
 * One wallet that can approve a checkout, in wire form: its registry id, its name, the wallet URL of the checkout,
 * and either the approval MCP tool of the wallet, which the agent calls with `{"checkout_url": checkout_url}`, or the
 * page of the processor's hosted wallet at `approval_url`, which the buyer opens.
 */
export type WalletOption =
  | {wallet_id: string; name: string; checkout_url: string; tool: string; approval_url?: never}
  | {wallet_id: string; name: string; checkout_url: string; approval_url: string; tool?: never};

/**
 * The `payment_required` body that the merchant returns to the agent, in wire form. `maximum_total_cents` and
 * `expected_total_cents` are in integer cents, `arguments` holds the arguments of the paid tool call, and
 * `next_step` is a plain-text instruction for the agent.
 */
export type CheckoutHandoffPayload = {
  status: typeof HandoffStatus.PaymentRequired;
  merchant_mcp_url: string;
  tool: string;
  checkout_id: string;
  /** The wallet URL of the checkout: the agent passes it to the wallet that approves. It holds the capability of the checkout. */
  checkout_url: string;
  /** Authoritative list of buyer-facing line item snapshots included in this checkout (omitted for budget-only checkouts). */
  line_items?: readonly LineItem[];
  maximum_total_cents: number;
  /** Expected spend derived from `line_items` or explicit budget. */
  expected_total_cents: number;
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
  wallets: WalletOption[];
  next_step: string;
};

/** The handoff that Lane answers: the tool arguments never leave the merchant, and the client adds them back. */
export type PaymentRequiredPayload = Omit<CheckoutHandoffPayload, 'arguments'>;

/**
 * The options of `Quote.freeze`. The handle names the quote: with the caller it names the one checkout of this
 * purchase. The first call freezes the quote, mints its checkout id and signs its CartMandate; a repeat with the same
 * lines and tool binding answers the same frozen quote with `duplicate: true`. Pass `tool` and `args` to bind the
 * CartMandate to one tool name and argument hash (the client sends only the hash of `args`), or omit them so many
 * tools can bill one quote. The lines come from `lineItems`, from the one line of `price` (with optional
 * `lineItemId`/`item`), from `budget` for a cart with no line items, or, when the call names none, from the lines of
 * the quote. Every amount is in integer cents, and `expiresInSeconds` is the lifetime of the CartMandate in seconds.
 */
export type FreezeOptions<Args = unknown> = FreezeCommon & FreezeLines & ToolBindingOptions<Args>;

/** The fields of every `freeze` call. */
type FreezeCommon = {
  /** Optional explicit MCP resource URL for multi-resource servers; MUST be listed in `resources`. */
  resource?: URL;
  /**
   * The payment methods that this cart accepts, from the `supportedPaymentMethods` of `createLanePayments`. Lane signs
   * them into the CartMandate. Defaults to the merchant's list; an entry outside it throws `TypeError`.
   */
  supportedPaymentMethods?: readonly PaymentMethod[];
  requiredBuyerFields?: readonly BuyerField[];
  /** The budget ceiling that the buyer approves, in integer cents. Defaults to the expected total and must not be less. */
  maximumTotalCents?: number;
  expiresInSeconds?: number;
  quoteExtensions?: JsonExtensions;
  /**
   * True for a new purchase on a quote whose checkout is closed or cancelled, or can no longer be approved: Lane
   * freezes the quote again with a new checkout id, which needs a new approval. Without it, Lane refuses such a quote
   * with `checkout_closed`.
   */
  newCheckout?: boolean;
};

/** A cart with no line items: the expected total that the buyer approves and what it pays for. */
export type BudgetOnly = {
  expectedTotalCents: number;
  description?: string;
};

/**
 * The lines of a `freeze` call: several `lineItems`, the one line of `price` (with an optional catalog `lineItemId`
 * or inline `item`, `quantity` and `extensions`), a `budget`, or none, for the lines of the quote.
 */
type FreezeLines =
  | {
      lineItems: readonly LineItemInput[];
      price?: never;
      lineItemId?: never;
      item?: never;
      quantity?: never;
      extensions?: never;
      budget?: never;
    }
  | {
      lineItems?: never;
      /**
       * The price of the one line of the call: integer cents for a fixed price, or a `price.*` builder. It is the price
       * of the whole line; `quantity` does not multiply it.
       */
      price: number | LineItemPrice;
      lineItemId?: string;
      item?: string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem;
      quantity?: number;
      extensions?: JsonExtensions;
      budget?: never;
    }
  | {
      lineItems?: never;
      price?: never;
      lineItemId?: never;
      item?: never;
      quantity?: never;
      extensions?: never;
      budget: BudgetOnly;
    }
  | {
      lineItems?: never;
      price?: never;
      lineItemId?: never;
      item?: never;
      quantity?: never;
      extensions?: never;
      budget?: never;
    };

/** The tool binding of a call: a tool name and the arguments whose hash it binds, or neither. */
export type ToolBindingOptions<Args> =
  | {
      /** The tool name that the CartMandate binds. */
      tool: string;
      /** The tool arguments whose SHA-256 hash the CartMandate binds; they never leave the merchant. Defaults to `{}`. */
      args?: Args;
    }
  | {
      tool?: never;
      args?: never;
    };

/**
 * The options of `Quote.checkout`. The tool binding must equal the binding of the frozen CartMandate; without `tool`,
 * the handle sends the binding of its own `freeze`.
 */
export type CheckoutOptions<Args = unknown> = ToolBindingOptions<Args> & {
  /**
   * The merchant's own opaque id for the user; never an email or other personal data. The first authorized purchase
   * binds it to the buyer of the approving wallet, and Lane refuses a later purchase that another buyer approves with
   * `buyer_identity_mismatch`. Only `identities.update` moves the binding.
   */
  customerId?: string;
};

/** The answer of `Quote.freeze`: the checkout id that the freeze minted and the signed CartMandate. */
export type FrozenQuote = {
  readonly quoteId: string;
  /** The checkout id, the `jti` of the CartMandate. */
  readonly checkoutId: string;
  readonly cartMandateJws: string;
  readonly cartHash: string;
  readonly lineItems: readonly LineItem[];
  readonly expectedTotalCents: number;
  readonly maximumTotalCents: number;
  readonly expiresAt: Instant;
  /** True when an earlier freeze with the same lines and tool binding froze the quote. */
  readonly duplicate: boolean;
};

/** A tool binding as Lane receives it: the tool, the hash of its arguments, and the contract hash of a wrapper tool. */
export type ToolBinding = {
  tool: string;
  argsHash: string;
  contractHash?: string;
};

/** The tool and the contract hash that one inline line of a cart pays for, in a cart that serves many calls. */
export type LineTool = {
  lineItemId: string;
  tool: string;
  contractHash: string;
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
    ...(s.payment_mandate_jws !== undefined ? {paymentMandateJws: s.payment_mandate_jws} : {}),
    ...(s.payment_receipt_jws !== undefined ? {paymentReceiptJws: s.payment_receipt_jws} : {}),
    subscriptions: (s.subscriptions ?? []).map(subscriptionFields),
    ...(s.checkout_url !== undefined ? {checkoutUrl: s.checkout_url} : {}),
    ...(s.rejection_receipt_jws !== undefined ? {rejectionReceiptJws: s.rejection_receipt_jws} : {}),
    ...(s.authorization !== undefined ? {authorization: authorizationToProto(s.authorization)} : {}),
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
    payment_mandate_jws: s.paymentMandateJws,
    payment_receipt_jws: s.paymentReceiptJws,
    subscriptions: s.subscriptions.length > 0 ? s.subscriptions.map((sub, i) => subscriptionOf(sub, `${field}.subscriptions[${i}]`)) : undefined,
    checkout_url: s.checkoutUrl,
    rejection_receipt_jws: s.rejectionReceiptJws,
    authorization: authorizationOf(s.authorization, `${field}.authorization`) ?? undefined,
  });
}

/** Converts a `WalletOption` to a proto `WalletMethod` init shape. */
export function walletFields(w: WalletOption): MessageInitShape<typeof WalletMethodSchema> {
  return {
    walletId: w.wallet_id,
    name: w.name,
    checkoutUrl: w.checkout_url,
    approval: w.tool !== undefined ? {case: 'tool', value: w.tool} : {case: 'approvalUrl', value: w.approval_url},
  };
}

/** Reads a `WalletOption` from a proto `WalletMethod`. */
export function walletOf(w: ProtoWalletMethod, field: string): WalletOption {
  const base = {wallet_id: w.walletId, name: w.name, checkout_url: w.checkoutUrl};
  switch (w.approval.case) {
    case 'tool':
      return {...base, tool: w.approval.value};
    case 'approvalUrl':
      return {...base, approval_url: w.approval.value};
    default:
      throw new WireError(`${field} needs exactly one of tool and approval_url`);
  }
}

/** Converts a `PaymentRequiredPayload` (without tool arguments) to a proto `ApprovalRequired` init shape. */
export function requiredFields(h: PaymentRequiredPayload): MessageInitShape<typeof ApprovalRequiredSchema> {
  return {
    merchantMcpUrl: h.merchant_mcp_url,
    tool: h.tool,
    checkoutId: h.checkout_id,
    lineItems: (h.line_items ?? []).map(LINE_ITEM.toProto),
    maximumTotalCents: centsToProto(h.maximum_total_cents, 'maximum_total_cents'),
    expectedTotalCents: centsToProto(h.expected_total_cents, 'expected_total_cents'),
    ...(h.description !== undefined ? {description: h.description} : {}),
    currency: h.currency,
    requestedBuyerFields: (h.requested_buyer_fields ?? []).map((f) => buyerFieldCodec.toProto(f, 'requested_buyer_fields')),
    acceptedProcessors: h.accepted_processors.map((p) => ({processorClientId: p.processor_client_id, ...(p.name !== undefined ? {name: p.name} : {})})),
    checkoutUrl: h.checkout_url,
    wallets: h.wallets.map(walletFields),
    nextStep: h.next_step,
  };
}

/** Reads a `PaymentRequiredPayload` from a proto `ApprovalRequired`. An empty line or buyer field list stays absent. */
export function requiredOf(p: ProtoApprovalRequired): PaymentRequiredPayload {
  const maxTotal = centsFromProto(p.maximumTotalCents, 'maximum_total_cents');
  return defined({
    status: HandoffStatus.PaymentRequired,
    merchant_mcp_url: p.merchantMcpUrl,
    tool: p.tool,
    checkout_id: p.checkoutId,
    line_items: p.lineItems.length > 0 ? p.lineItems.map((l, i) => LINE_ITEM.fromProto(l, `line_items[${i}]`)) : undefined,
    maximum_total_cents: maxTotal,
    expected_total_cents: centsFromProto(p.expectedTotalCents, 'expected_total_cents'),
    description: p.description,
    currency: currency(p.currency, 'currency'),
    requested_buyer_fields:
      p.requestedBuyerFields.length > 0 ? p.requestedBuyerFields.map((f, i) => buyerFieldCodec.fromProto(f, `requested_buyer_fields[${i}]`)) : undefined,
    accepted_processors: p.acceptedProcessors.map((a) => defined({processor_client_id: a.processorClientId, name: a.name})),
    checkout_url: p.checkoutUrl,
    wallets: p.wallets.map((w, i) => walletOf(w, `wallets[${i}]`)),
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

/** The `authorized` answer of `OpenCheckout` in local form. */
export type PaymentAuthorizedResult = {
  checkout: CheckoutData;
  session: CheckoutSession;
  lineItems: readonly LineItem[];
  buyer: BuyerInfo | null;
  customerId?: string;
  authorization?: AuthorizationSummary;
};

/** Converts an authorized answer to a proto `PaymentAuthorized` init shape; a `null` buyer stays absent. */
export const authorizedFields = (a: PaymentAuthorizedResult): MessageInitShape<typeof PaymentAuthorizedSchema> => ({
  checkout: new Checkout(a.checkout).toProto(),
  session: sessionFields(a.session),
  lineItems: a.lineItems.map(LINE_ITEM.toProto),
  ...(a.buyer ? {buyer: buyerFields(a.buyer)} : {}),
  ...(a.customerId !== undefined ? {customerId: a.customerId} : {}),
  ...(a.authorization !== undefined ? {authorization: authorizationToProto(a.authorization)} : {}),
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
    authorization: authorizationOf(p.authorization) ?? undefined,
  });
}

/** The lines of a `freeze` call as Lane receives them: inline lines, a budget, or the lines of the quote. */
export type FreezeLinesInput = {lineItems: readonly LineItemInput[]} | {budget: BudgetOnly} | 'stored';

/** Answers the inline lines of a `freeze` call: `lineItems`, the one line of `price`, a `budget`, or the lines of the quote. */
export function freezeLinesOf(quoteId: string, options: FreezeOptions): FreezeLinesInput {
  if (options.budget !== undefined) return {budget: options.budget};
  if (options.lineItems !== undefined) return {lineItems: options.lineItems};
  if (options.price === undefined) return 'stored';
  const price = priceOf(options.price);
  if (price instanceof DiscountPrice && options.lineItemId === undefined && typeof options.item !== 'string' && !isDiscountLineItem(options.item)) {
    throw new TypeError('DiscountPrice can only be attached to a DiscountLineItem');
  }
  assertLineItemPrice(options.item, price);
  const head =
    options.lineItemId !== undefined || options.item !== undefined
      ? {
          ...(options.lineItemId !== undefined ? {lineItemId: options.lineItemId} : {}),
          ...(options.item !== undefined ? {item: options.item} : {}),
        }
      : {id: options.tool ? `tool:${options.tool}` : `session:${quoteId}`, title: options.tool ?? quoteId};
  return {
    lineItems: [
      {
        ...head,
        ...(options.quantity !== undefined ? {quantity: options.quantity} : {}),
        ...(options.extensions !== undefined ? {extensions: options.extensions} : {}),
        price: options.price,
      },
    ],
  };
}

/** Converts a `ToolBinding` to a proto `ToolBinding` init shape. */
export const toolBindingFields = (b: ToolBinding) => ({
  tool: b.tool,
  argsHash: b.argsHash,
  ...(b.contractHash !== undefined ? {contractHash: b.contractHash} : {}),
});

/** Converts one `freeze` call for `quoteId` by `caller` to a proto `FreezeQuoteRequest` init shape. */
export function freezeFields(
  quoteId: string,
  caller: CallerIdentity,
  call: {
    lines: FreezeLinesInput;
    binding?: ToolBinding;
    lineTools?: readonly LineTool[];
    supportedPaymentMethods?: {wallets: readonly string[]; hostedCard: boolean};
    resource?: URL;
    requiredBuyerFields?: readonly BuyerField[];
    maximumTotalCents?: number;
    expiresInSeconds?: number;
    quoteExtensions?: JsonExtensions;
    newCheckout?: boolean;
    clientSigning?: boolean;
    signedMandates?: readonly SignedMandate[];
  },
): MessageInitShape<typeof FreezeQuoteRequestSchema> {
  const {lines} = call;
  return {
    quoteId,
    actor: ACTOR.toProto(caller),
    lines:
      lines === 'stored'
        ? {case: 'stored', value: {}}
        : 'budget' in lines
          ? {
              case: 'budgetOnly',
              value: {
                description: lines.budget.description ?? '',
                expectedTotalCents: centsToProto(lines.budget.expectedTotalCents, 'budget.expected_total_cents'),
              },
            }
          : {case: 'inline', value: {lineItems: lines.lineItems.map(lineFields)}},
    ...(call.binding ? {toolBinding: toolBindingFields(call.binding)} : {}),
    ...(call.lineTools?.length ? {lineTools: call.lineTools.map((l) => ({lineItemId: l.lineItemId, tool: l.tool, contractHash: l.contractHash}))} : {}),
    ...(call.supportedPaymentMethods ? {supportedPaymentMethods: {wallets: [...call.supportedPaymentMethods.wallets], hostedCard: call.supportedPaymentMethods.hostedCard}} : {}),
    ...(call.resource ? {resource: call.resource.href} : {}),
    requiredBuyerFields: (call.requiredBuyerFields ?? []).map((f) => buyerFieldCodec.toProto(f, 'required_buyer_fields')),
    ...(call.maximumTotalCents !== undefined ? {maximumTotalCents: centsToProto(call.maximumTotalCents, 'maximum_total_cents')} : {}),
    ...(call.expiresInSeconds !== undefined ? {expiresInSeconds: call.expiresInSeconds} : {}),
    ...(call.quoteExtensions ? {quoteExtensions: jsonObject(call.quoteExtensions, 'quote_extensions')} : {}),
    ...(call.newCheckout ? {newCheckout: true} : {}),
    ...(call.clientSigning ? {clientSigning: true} : {}),
    ...(call.signedMandates?.length ? {signedMandates: signedMandatesToProto(call.signedMandates)} : {}),
  };
}

/** Reads a `FrozenQuote` from a proto `FrozenQuote`. */
export function frozenOf(p: ProtoFrozenQuote): FrozenQuote {
  if (!p.expiresAt) throw new WireError('frozen.expires_at is required');
  return {
    quoteId: p.quoteId,
    checkoutId: p.checkoutId,
    cartMandateJws: p.cartMandateJws,
    cartHash: p.cartHash,
    lineItems: p.lineItems.map((l, i) => LINE_ITEM.fromProto(l, `frozen.line_items[${i}]`)),
    expectedTotalCents: centsFromProto(p.expectedTotalCents, 'frozen.expected_total_cents'),
    maximumTotalCents: centsFromProto(p.maximumTotalCents, 'frozen.maximum_total_cents'),
    expiresAt: instantFromProto(p.expiresAt, 'frozen.expires_at'),
    duplicate: p.duplicate,
  };
}
