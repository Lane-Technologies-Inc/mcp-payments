/**
 * @file Unified `startBillingSession` implementation (routing automatically between `CheckoutService/RequirePayment`
 * and `CheckoutService/OpenCheckout`), together with `PaidCheckoutFields` and non-admitted result shapes.
 */

import {lineFields, type LineItemInput} from '../line-items/line-items.js';
import type {Checkout} from '../checkout/checkout.js';
import {
  authorizedOf,
  startBillingSessionFields,
  type CheckoutHandoffPayload,
  type StartBillingSessionOptions,
} from '../checkout/handoff.js';
import {callerToProto, type CallerIdentity} from '../checkout/identities.js';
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
  type SignedMandate,
} from '../lib/proto.js';
import {decodeOpenPaymentMandate, type OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import {PaymentReceiptMandate} from '../mandates/receipts.js';
import {signedMandatesToProto} from '../signer/signing-hook.js';
import {LaneManagedApiError, type ProcessorClients} from '../transport/connect.js';
import {
  ap2ErrorResult,
  argsHash,
  callLines,
  cartCheckFor,
  handoffOf,
  plainOutboundResult,
  settled,
  withClientSigning,
  type ActingCaller,
} from './base.js';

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

/** Handoff outcome of `startBillingSession` when buyer approval is required before the tool can proceed. */
export type StartBillingSessionHandoff = {
  paid: false;
  stage: 'handoff';
  handoff: CheckoutHandoffPayload;
  response: McpToolResult;
};

/** Refusal outcome of `startBillingSession` when Lane or caller auth rejects the request. */
export type StartBillingSessionRefused = {
  paid: false;
  stage: 'refused';
  errorCode: Ap2ErrorCode;
  message: string;
  response: McpToolResult;
};

/** Any non-paid outcome of `startBillingSession`: a buyer approval handoff or a refusal. */
export type BillingSessionNotAdmitted = StartBillingSessionHandoff | StartBillingSessionRefused;

const refusedResult = ({errorCode, message}: {errorCode: Ap2ErrorCode; message: string}): StartBillingSessionRefused => ({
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

/** True when `options` carries fields supported only by `CheckoutService/RequirePayment`. */
export function hasRequirePaymentOnlyFields(options: Partial<StartBillingSessionOptions>): boolean {
  return (
    options.customerId !== undefined ||
    options.savePaymentMethod !== undefined ||
    options.paymentMethod !== undefined ||
    options.savedCards !== undefined ||
    options.expiresInSeconds !== undefined ||
    options.sessionExtensions !== undefined
  );
}

/** The `outcome` of a `RequirePayment` and of an `OpenCheckout` answer, which hold the same members. */
type Outcome = Awaited<ReturnType<ProcessorClients['checkout']['requirePayment']>>['outcome'];

async function admission<P>(
  on: Extract<ActingCaller, {ok: true}>,
  rpc: 'RequirePayment' | 'OpenCheckout',
  send: (signedMandates?: readonly SignedMandate[]) => Promise<{outcome: Outcome}>,
  cart: ReturnType<typeof cartCheckFor>,
  args: unknown,
  paid: (fields: PaidCheckoutFields) => P,
): Promise<BillingSessionNotAdmitted | P> {
  const field = rpc === 'RequirePayment' ? 'require_payment' : 'open_checkout';
  const o = settled(await withClientSigning(on.client, {name: rpc, field}, send, () => ({cart})));
  if (o.case === 'refused') return refusedResult(o);
  if (o.case === 'authorized') return paid(paidFields(on.caller, authorizedOf(o.value)));
  const handoff = handoffOf(o.value, args, on.client.wallets);
  return {paid: false, stage: 'handoff', handoff, response: plainOutboundResult(handoff)};
}

function openLineItemsOf(sessionId: string, options: StartBillingSessionOptions): readonly LineItemInput[] {
  if (options.lineItems !== undefined && options.price !== undefined) {
    throw new TypeError('lane.startBillingSession takes either lineItems or price, not both');
  }
  if (options.lineItems !== undefined) return options.lineItems;
  if (options.price === undefined) return [];
  if (options.lineItemId !== undefined || options.item !== undefined) {
    return [
      {
        ...(options.lineItemId !== undefined ? {lineItemId: options.lineItemId} : {}),
        ...(options.item !== undefined ? {item: options.item} : {}),
        ...(options.quantity !== undefined ? {quantity: options.quantity} : {}),
        ...(options.extensions !== undefined ? {extensions: options.extensions} : {}),
        price: options.price,
      },
    ];
  }
  return [
    {
      id: options.tool ? `tool:${options.tool}` : `session:${sessionId}`,
      title: options.tool ?? options.description ?? sessionId,
      ...(options.quantity !== undefined ? {quantity: options.quantity} : {}),
      ...(options.extensions !== undefined ? {extensions: options.extensions} : {}),
      price: options.price,
    },
  ];
}

/**
 * Starts or resumes a paid billing session for the resolved caller. Routes automatically to
 * `CheckoutService/RequirePayment` when tool-bound payment options (`tool` + `args`, or `customerId` /
 * `savePaymentMethod` / `paymentMethod` / `savedCards` / `expiresInSeconds` / `sessionExtensions`) are provided, and
 * to `CheckoutService/OpenCheckout` when `tool` or `args` is omitted or `reopenClosedSession` is set. Tool arguments
 * never leave the merchant.
 */
export async function startBillingSession<Args = unknown, P = PaidCheckoutFields>(
  on: ActingCaller,
  options: StartBillingSessionOptions<Args>,
  paid: (fields: PaidCheckoutFields) => P,
): Promise<BillingSessionNotAdmitted | P> {
  const {merchant, explicitResource, rpc, toolContracts, paymentMethods, savePaymentMethod, clientSigning} = on.client;
  const resolvedResource =
    options.resource !== undefined
      ? merchant.resolveResource(options.resource)
      : explicitResource
        ? merchant.resource
        : undefined;
  const checkResource = resolvedResource ?? merchant.resource;
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
  if (!sessionId) {
    throw new TypeError(`lane.startBillingSession${options.tool ? `("${options.tool}")` : ''} requires a non-empty sessionId`);
  }
  const requireOnly = hasRequirePaymentOnlyFields(options);
  if (requireOnly && options.reopenClosedSession) {
    throw new TypeError(
      'lane.startBillingSession cannot combine reopenClosedSession with customerId, savePaymentMethod, paymentMethod, savedCards, expiresInSeconds, or sessionExtensions',
    );
  }
  if (requireOnly && options.tool === undefined) {
    throw new TypeError(
      'lane.startBillingSession requires tool when customerId, savePaymentMethod, paymentMethod, savedCards, expiresInSeconds, or sessionExtensions is set',
    );
  }
  if (!on.ok) return refusedResult(on);

  const useOpenCheckout =
    !requireOnly && (options.reopenClosedSession === true || options.tool === undefined || options.args === undefined);

  if (useOpenCheckout) {
    const lineItems = openLineItemsOf(sessionId, options);
    const hash = options.args !== undefined ? argsHash(options.args) : undefined;
    const contractHash = options.tool !== undefined ? (toolContracts.get(options.tool) ?? undefined) : undefined;
    const lines = callLines({lineItems});
    const rails = options.paymentMethods?.length ? options.paymentMethods : paymentMethods;
    const request = {
      cartId: sessionId,
      caller: callerToProto(on.caller),
      ...(options.tool !== undefined ? {tool: options.tool} : {}),
      ...(hash !== undefined ? {argsHash: hash} : {}),
      ...(contractHash ? {contractHash} : {}),
      ...(resolvedResource !== undefined ? {resource: resolvedResource.href} : {}),
      lineItems: lineItems.map(lineFields),
      ...(options.budgetCents !== undefined ? {budgetCents: centsToProto(options.budgetCents, 'budget_cents')} : {}),
      ...(options.predictedBudgetCents !== undefined
        ? {predictedBudgetCents: centsToProto(options.predictedBudgetCents, 'predicted_budget_cents')}
        : {}),
      ...(options.description !== undefined ? {description: options.description} : {}),
      paymentMethods: (rails ?? []).map((m) => paymentMethodRailCodec.toProto(m, 'payment_methods')),
      requiredBuyerFields: (options.requiredBuyerFields ?? []).map((f) => buyerFieldCodec.toProto(f, 'required_buyer_fields')),
      ...(options.reopenClosedSession ? {reopenClosedCart: true} : {}),
      ...(clientSigning ? {clientSigning: true} : {}),
    };
    const cart = cartCheckFor(on.client, {
      resource: checkResource.href,
      sub: on.caller.sub,
      ...(options.tool !== undefined ? {tool: options.tool} : {}),
      ...(hash !== undefined ? {argsHash: hash} : {}),
      ...(contractHash ? {contractHash} : {}),
      ...(lines ? {lines} : {}),
      ...(options.budgetCents !== undefined ? {budgetCents: options.budgetCents} : {}),
      ...(options.predictedBudgetCents !== undefined ? {predictedBudgetCents: options.predictedBudgetCents} : {}),
      ...(options.description !== undefined ? {description: options.description} : {}),
      ...(options.requiredBuyerFields ? {requiredBuyerFields: options.requiredBuyerFields} : {}),
      cartExtensions: undefined,
    });
    const send = (signedMandates?: readonly SignedMandate[]) =>
      rpc.checkout.openCheckout({...request, ...(signedMandates ? {signedMandates: signedMandatesToProto(signedMandates)} : {})});
    return admission(on, 'OpenCheckout', send, cart, options.args ?? null, paid);
  }

  const {args: rawArgs, reopenClosedSession: _reopen, tool: rawTool, ...call} = options;
  const toolName = rawTool!;
  const callArgs = rawArgs !== undefined ? rawArgs : {};
  const baseRequest = {
    ...call,
    tool: toolName,
    ...(resolvedResource !== undefined ? {resource: resolvedResource} : {}),
    caller: on.caller,
    contractHash: toolContracts.get(toolName) ?? undefined,
    paymentMethods: options.paymentMethods?.length ? options.paymentMethods : paymentMethods,
    savePaymentMethod: options.savePaymentMethod ?? savePaymentMethod,
    argsHash: argsHash(callArgs),
    ...(clientSigning ? {clientSigning: true} : {}),
  };
  const lines = callLines(options);
  const cart = cartCheckFor(on.client, {
    resource: checkResource.href,
    sub: on.caller.sub,
    tool: toolName,
    argsHash: baseRequest.argsHash,
    ...(baseRequest.contractHash ? {contractHash: baseRequest.contractHash} : {}),
    ...(lines ? {lines} : {}),
    ...(options.budgetCents !== undefined ? {budgetCents: options.budgetCents} : {}),
    ...(options.predictedBudgetCents !== undefined ? {predictedBudgetCents: options.predictedBudgetCents} : {}),
    ...(options.description !== undefined ? {description: options.description} : {}),
    ...(options.requiredBuyerFields ? {requiredBuyerFields: options.requiredBuyerFields} : {}),
    cartExtensions: options.sessionExtensions,
    ...(options.expiresInSeconds !== undefined ? {expiresInSeconds: options.expiresInSeconds} : {}),
  });
  const send = (signedMandates?: readonly SignedMandate[]) =>
    rpc.checkout.requirePayment(startBillingSessionFields(sessionId, {...baseRequest, ...(signedMandates ? {signedMandates} : {})}));
  return admission(on, 'RequirePayment', send, cart, callArgs, paid);
}
