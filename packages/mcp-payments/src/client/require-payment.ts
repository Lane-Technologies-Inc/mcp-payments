/**
 * @file `requirePayment`, `openCheckout`, `PaidCheckout`, and their option and result types.
 */

import {lineFields, type LineItemInput} from '../catalog/products.js';
import type {Checkout} from '../checkout/checkout.js';
import {authorizedOf, requirePaymentFields, type CheckoutHandoffPayload, type RequirePaymentOptions} from '../checkout/handoff.js';
import type {CallerIdentity} from '../checkout/identities.js';
import {outboundSavedCard, type SavedCard} from '../checkout/payment-methods.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import type {McpToolResult} from '../lib/common.js';
import {decodeJwtPayload} from '../lib/crypto.js';
import {
  buyerFieldCodec,
  centsToProto,
  paymentMethodRailCodec,
  type Ap2ErrorCode,
  type BuyerField,
  type PaymentMethodRail,
  type SignedMandate,
} from '../lib/proto.js';
import {decodeOpenPaymentMandate, type OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import {PaymentReceiptMandate} from '../mandates/receipts.js';
import {checkPreparedMandates, signMandates, signedMandatesToProto} from '../signer/signing-hook.js';
import {LaneManagedApiError, type ProcessorClients} from '../transport/connect.js';
import {
  ActorClient,
  actingOf,
  ap2ErrorResult,
  argsHash,
  callLines,
  cartCheck,
  handoffOf,
  plainOutboundResult,
  settled,
  type ActingCaller,
} from './base.js';
import {emitCharge, type CheckoutChargeOptions, type EmitChargeResult} from './charges.js';
import {updateCheckoutPricing, type UpdateCheckoutPricingOptions, type UpdateCheckoutPricingResult} from './pricing.js';
import {closeCheckout, type CloseCheckoutOptions} from './settlement.js';

/**
 * The options of `openCheckout`: the merchant-set `cartId` of the caller, optional line items or budget-only envelope,
 * and what a checkout that the call opens binds. It binds the cart/budget always, and the tool, the hash of `args` and
 * the tool contract hash only when the options name `tool` and `args`.
 */
export type OpenCheckoutOptions<Args = unknown> = {
  cartId: string;
  tool?: string;
  /** The tool arguments whose hash the checkout binds; they never leave the merchant. */
  args?: Args;
  /** The line items of a cart that holds no lines of its own. */
  lineItems?: readonly LineItemInput[];
  /** Explicit budget ceiling in integer cents (required `>= 1` for budget-only checkouts without line items or `SessionCart` lines). */
  budgetCents?: number;
  /** Optional initial predicted total in integer cents for budget-only checkouts (`0 <= predictedBudgetCents <= budgetCents`). */
  predictedBudgetCents?: number;
  /** Optional buyer-facing checkout summary. */
  description?: string;
  /** Optional payment method rails advertised in the approval handoff. */
  paymentMethods?: readonly PaymentMethodRail[];
  requiredBuyerFields?: readonly BuyerField[];
  /**
   * True for a new purchase on a cart whose checkout is closed or cancelled, or can no longer be approved: Lane opens a
   * new checkout, which needs a new approval. Without it, Lane refuses such a cart with `ap2_checkout_closed`.
   */
  reopenClosedCart?: boolean;
  /** Optional explicit MCP resource URL for multi-resource servers; MUST be listed in `merchant.resources`. */
  resource?: URL;
};

/** The data of a paid answer: the caller, the customer, the verified mandate and receipt, the card, the checkout and the buyer. */
export type PaidCheckoutFields = {
  caller: CallerIdentity;
  customerId?: string;
  mandate: OpenPaymentMandate;
  paymentReceipt: PaymentReceiptMandate;
  paymentMethod?: SavedCard;
  checkout: Checkout;
  buyer: BuyerInfo | null;
};

/**
 * The paid answer of `requirePayment`, for the caller of the client that asked. `emitCharge`,
 * `updatePricing`, and `withReceipt` run on its checkout as that caller.
 */
export class PaidCheckout extends ActorClient {
  readonly paid = true;
  declare readonly caller: CallerIdentity;
  declare readonly customerId?: string;
  declare readonly mandate: OpenPaymentMandate;
  declare readonly paymentReceipt: PaymentReceiptMandate;
  declare readonly paymentMethod?: SavedCard;
  declare readonly checkout: Checkout;
  declare readonly buyer: BuyerInfo | null;

  constructor(fields: PaidCheckoutFields) {
    super();
    Object.assign(this, fields);
  }

  /** Bills one line (or unattached budget-only charge) of this checkout; see `CheckoutClient.emitCharge`. */
  async emitCharge(input: Omit<CheckoutChargeOptions, 'checkoutId' | 'cartId'>): Promise<EmitChargeResult> {
    return emitCharge(await actingOf(this), {...input, checkoutId: this.checkout.checkoutId});
  }

  /** Submits or adjusts variable line item prices (or budget-only estimates) for this checkout without emitting a billing event. */
  async updatePricing(
    input: Omit<UpdateCheckoutPricingOptions, 'checkoutId'> = {},
  ): Promise<UpdateCheckoutPricingResult> {
    return updateCheckoutPricing(await actingOf(this), {...input, checkoutId: this.checkout.checkoutId});
  }

  /** Closes this checkout and answers its MCP result; a refusal throws an `Error` with `code`. */
  async withReceipt(input: Omit<CloseCheckoutOptions, 'checkoutId'>): Promise<McpToolResult> {
    const closed = await closeCheckout(await actingOf(this), {...input, checkoutId: this.checkout.checkoutId});
    if (!closed.ok) throw Object.assign(new Error(`${closed.errorCode}: ${closed.message}`), {code: closed.errorCode});
    return closed.result;
  }
}

/**
 * The answer of `requirePayment`, discriminated by `paid` and `stage`: the handoff to return to the agent, a
 * refusal with its MCP error result, or a `PaidCheckout` with the verified mandate and receipt, whose `emitCharge`,
 * `updatePricing`, and `withReceipt` run on its checkout for its caller.
 */
export type RequirePaymentResult =
  | {
      paid: false;
      stage: 'handoff';
      handoff: CheckoutHandoffPayload;
      response: McpToolResult;
    }
  | {
      paid: false;
      stage: 'refused';
      errorCode: Ap2ErrorCode;
      message: string;
      response: McpToolResult;
    }
  | PaidCheckout;

const refusedResult = ({errorCode, message}: {errorCode: Ap2ErrorCode; message: string}): RequirePaymentResult => ({
  paid: false,
  stage: 'refused',
  errorCode,
  message,
  response: ap2ErrorResult(errorCode, message),
});

function paidFields(identity: PaidCheckoutFields['caller'], a: ReturnType<typeof authorizedOf>): PaidCheckoutFields {
  const {session} = a;
  const receiptJws = session.payment_receipt_jws;
  const mandateJws = session.payment_mandate_jws;
  if (!receiptJws) {
    throw new LaneManagedApiError(502, 'authorized checkout session is missing payment_receipt_jws', undefined, {code: 'internal'});
  }
  if (!mandateJws) {
    throw new LaneManagedApiError(502, 'authorized checkout session is missing payment_mandate_jws', undefined, {code: 'internal'});
  }
  const paymentMethod = outboundSavedCard(session.payment_method);
  return {
    caller: identity,
    ...(a.customerId ? {customerId: a.customerId} : {}),
    mandate: decodeOpenPaymentMandate(mandateJws),
    paymentReceipt: new PaymentReceiptMandate({
      ...(decodeJwtPayload(receiptJws) as unknown as ConstructorParameters<typeof PaymentReceiptMandate>[0]),
      jws: receiptJws,
    }),
    ...(paymentMethod ? {paymentMethod} : {}),
    checkout: a.checkout,
    buyer: a.buyer,
  };
}

/** The `outcome` of a `RequirePayment` and of an `OpenCheckout` answer, which hold the same members. */
type Outcome = Awaited<ReturnType<ProcessorClients['checkout']['requirePayment']>>['outcome'];

async function admission(
  on: Extract<ActingCaller, {ok: true}>,
  rpc: 'RequirePayment' | 'OpenCheckout',
  send: (signedMandates?: readonly SignedMandate[]) => Promise<{outcome: Outcome}>,
  cart: ReturnType<typeof cartCheck>,
  args: unknown,
  paid: (fields: PaidCheckoutFields) => PaidCheckout,
): Promise<RequirePaymentResult> {
  let o = settled((await send()).outcome);
  if (o.case === 'signingRequired') {
    if (!on.client.clientSigning) {
      throw new LaneManagedApiError(502, `unexpected signing_required response from ${rpc} when clientSigning is disabled`, undefined, {code: 'internal'});
    }
    const name = rpc === 'RequirePayment' ? 'require_payment' : 'open_checkout';
    const signedMandates = await signMandates(checkPreparedMandates(name, o.value, {cart}), on.client.signer);
    o = settled((await send(signedMandates)).outcome);
    if (o.case === 'signingRequired') {
      throw new LaneManagedApiError(502, `unexpected second signing_required response from ${rpc}`, undefined, {code: 'internal'});
    }
  }
  if (o.case === 'refused') return refusedResult(o);
  if (o.case === 'authorized') return paid(paidFields(on.caller, authorizedOf(o.value)));
  const handoff = handoffOf(o.value, args, on.client.wallets);
  return {paid: false, stage: 'handoff', handoff, response: plainOutboundResult(handoff)};
}

/**
 * The paid-tool guard. It hashes the arguments and asks Lane with one `RequirePayment` call for the resolved caller:
 * the answer is the handoff for the agent, the authorized payment that `paid` turns into a `PaidCheckout`, or a
 * refusal. A handoff whose wallet option names a tool of no wallet of the client throws `WireError`. The tool arguments
 * never leave the merchant. A paid answer can repeat for one approval until the merchant closes or cancels the checkout.
 */
export async function requirePayment<Args = unknown>(
  on: ActingCaller,
  options: RequirePaymentOptions<Args>,
  paid: (fields: PaidCheckoutFields) => PaidCheckout,
): Promise<RequirePaymentResult> {
  const {merchant, rpc, toolContracts, paymentMethods, savePaymentMethod} = on.client;
  const resource = merchant.resolveResource(options.resource);
  const cartId = typeof options.cartId === 'string' ? options.cartId.trim() : '';
  if (!cartId) throw new TypeError(`lane.requirePayment("${options.tool}") requires a non-empty cartId`);
  if (!on.ok) return refusedResult(on);
  const {args, ...call} = options;
  const baseRequest = {
    ...call,
    resource,
    caller: on.caller,
    contractHash: toolContracts.get(options.tool) ?? undefined,
    paymentMethods: options.paymentMethods?.length ? options.paymentMethods : paymentMethods,
    savePaymentMethod: options.savePaymentMethod ?? savePaymentMethod,
    argsHash: argsHash(args),
    ...(on.client.clientSigning ? {clientSigning: true} : {}),
  };
  const lines = callLines(options);
  const acceptedProcessors = on.client.provider.keys ? [on.client.provider.keys.issuer] : undefined;
  const cart = cartCheck({
    resource: resource.href,
    sub: on.caller.sub,
    tool: options.tool,
    argsHash: baseRequest.argsHash,
    ...(baseRequest.contractHash ? {contractHash: baseRequest.contractHash} : {}),
    ...(lines ? {lines} : {}),
    ...(options.budgetCents !== undefined ? {budgetCents: options.budgetCents} : {}),
    ...(options.predictedBudgetCents !== undefined ? {predictedBudgetCents: options.predictedBudgetCents} : {}),
    ...(options.description !== undefined ? {description: options.description} : {}),
    ...(acceptedProcessors ? {acceptedProcessors} : {}),
    ...(options.requiredBuyerFields ? {requiredBuyerFields: options.requiredBuyerFields} : {}),
    cartExtensions: options.cartExtensions,
    ...(options.expiresInSeconds !== undefined ? {expiresInSeconds: options.expiresInSeconds} : {}),
  });
  const send = (signedMandates?: readonly SignedMandate[]) =>
    rpc.checkout.requirePayment(requirePaymentFields(cartId, {...baseRequest, ...(signedMandates ? {signedMandates} : {})}));
  return admission(on, 'RequirePayment', send, cart, args, paid);
}

/**
 * Opens or reads the checkout of the cart `cartId` of the resolved caller, and bills nothing, with one `OpenCheckout`
 * call. The answer is the handoff for the agent, a refusal, or the paid answer that `paid` builds. It binds the tool,
 * the hash of the arguments and the contract hash only when the options name `tool` and `args`; without them many
 * calls can bill the one checkout of a session cart. A paid answer of a checkout that is already authorized comes
 * from the stored authorization and carries no buyer. Throws `TypeError` for a blank `cartId`.
 */
export async function openCheckout<Args = unknown>(
  on: ActingCaller,
  options: OpenCheckoutOptions<Args>,
  paid: (fields: PaidCheckoutFields) => PaidCheckout,
): Promise<RequirePaymentResult> {
  const cartId = typeof options.cartId === 'string' ? options.cartId.trim() : '';
  if (!cartId) throw new TypeError('lane.openCheckout requires a non-empty cartId');
  if (!on.ok) return refusedResult(on);
  const {merchant, toolContracts, clientSigning, paymentMethods} = on.client;
  const resource = merchant.resolveResource(options.resource);
  const hash = options.args !== undefined ? argsHash(options.args) : undefined;
  const contractHash = options.tool !== undefined ? (toolContracts.get(options.tool) ?? undefined) : undefined;
  const lines = callLines(options);
  const rails = options.paymentMethods?.length ? options.paymentMethods : paymentMethods;
  const request = {
    cartId,
    caller: {sub: on.caller.sub, clientId: on.caller.clientId},
    ...(options.tool !== undefined ? {tool: options.tool} : {}),
    ...(hash !== undefined ? {argsHash: hash} : {}),
    ...(contractHash ? {contractHash} : {}),
    resource: resource.href,
    lineItems: (options.lineItems ?? []).map(lineFields),
    ...(options.budgetCents !== undefined ? {budgetCents: centsToProto(options.budgetCents, 'budget_cents')} : {}),
    ...(options.predictedBudgetCents !== undefined
      ? {predictedBudgetCents: centsToProto(options.predictedBudgetCents, 'predicted_budget_cents')}
      : {}),
    ...(options.description !== undefined ? {description: options.description} : {}),
    paymentMethods: (rails ?? []).map((m) => paymentMethodRailCodec.toProto(m, 'payment_methods')),
    requiredBuyerFields: (options.requiredBuyerFields ?? []).map((f) => buyerFieldCodec.toProto(f, 'required_buyer_fields')),
    ...(options.reopenClosedCart ? {reopenClosedCart: true} : {}),
    ...(clientSigning ? {clientSigning: true} : {}),
  };
  const acceptedProcessors = on.client.provider.keys ? [on.client.provider.keys.issuer] : undefined;
  const cart = cartCheck({
    resource: resource.href,
    sub: on.caller.sub,
    ...(options.tool !== undefined ? {tool: options.tool} : {}),
    ...(hash !== undefined ? {argsHash: hash} : {}),
    ...(contractHash ? {contractHash} : {}),
    ...(lines ? {lines} : {}),
    ...(options.budgetCents !== undefined ? {budgetCents: options.budgetCents} : {}),
    ...(options.predictedBudgetCents !== undefined ? {predictedBudgetCents: options.predictedBudgetCents} : {}),
    ...(options.description !== undefined ? {description: options.description} : {}),
    ...(acceptedProcessors ? {acceptedProcessors} : {}),
    ...(options.requiredBuyerFields ? {requiredBuyerFields: options.requiredBuyerFields} : {}),
    cartExtensions: undefined,
  });
  const send = (signedMandates?: readonly SignedMandate[]) =>
    on.client.rpc.checkout.openCheckout({...request, ...(signedMandates ? {signedMandates: signedMandatesToProto(signedMandates)} : {})});
  return admission(on, 'OpenCheckout', send, cart, options.args ?? null, paid);
}
