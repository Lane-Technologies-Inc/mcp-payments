/**
 * @file `freezeQuote` (`QuoteService/FreezeQuote`) and `openCheckout` (`CheckoutService/OpenCheckout`), the two steps
 * that take a quote to an authorized checkout, together with `PaidCheckoutFields` and the non-admitted result shapes.
 */

import type {AuthorizationSummary, Checkout} from '../checkout/checkout.js';
import {
  authorizedOf,
  freezeFields,
  freezeLinesOf,
  frozenOf,
  toolBindingFields,
  type CheckoutHandoffPayload,
  type CheckoutOptions,
  type FreezeOptions,
  type FrozenQuote,
  type LineTool,
  type ToolBinding,
} from '../checkout/handoff.js';
import {ACTOR, type CallerIdentity} from '../checkout/identities.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import type {McpToolResult} from '../lib/common.js';
import {decodeJwtPayload} from '../lib/crypto.js';
import type {RefusalCode, SignedMandate} from '../lib/proto.js';
import type {CartMandateLineTool} from '../mandates/cart-mandate.js';
import {decodeOpenPaymentMandate, type OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import {PaymentReceiptMandate} from '../mandates/receipts.js';
import {LanePaymentsError} from '../transport/connect.js';
import {
  argsHash,
  callLines,
  cartCheckFor,
  handoffOf,
  plainOutboundResult,
  refusalResult,
  settled,
  withClientSigning,
  type ActingCaller,
} from './base.js';
import {narrowedPaymentMethods, paymentMethodsWire} from './payment-methods.js';

/**
 * The data of a paid answer: the caller, the customer, the verified mandate and receipt, the checkout, the buyer, and
 * the admission state of the authorization window when the processor reports it.
 */
export type PaidCheckoutFields = {
  caller: CallerIdentity;
  customerId?: string;
  mandate: OpenPaymentMandate;
  paymentReceipt: PaymentReceiptMandate;
  checkout: Checkout;
  buyer: BuyerInfo | null;
  authorization: AuthorizationSummary | null;
};

/** Handoff outcome of `checkout` when buyer approval is required before the tool can proceed. */
export type ApprovalHandoff = {
  paid: false;
  stage: 'handoff';
  handoff: CheckoutHandoffPayload;
  response: McpToolResult;
};

/** Refusal outcome of `freeze` or `checkout` when Lane or caller auth rejects the request. */
export type QuoteRefused = {
  paid: false;
  stage: 'refused';
  errorCode: RefusalCode;
  message: string;
  response: McpToolResult;
};

/** Any non-paid outcome of `freeze` or `checkout`: a buyer approval handoff or a refusal. */
export type QuoteNotAdmitted = ApprovalHandoff | QuoteRefused;

/** Answers the refusal outcome of `errorCode` with its MCP result. */
export const quoteRefused = (errorCode: RefusalCode, message: string): QuoteRefused => ({
  paid: false,
  stage: 'refused',
  errorCode,
  message,
  response: refusalResult(errorCode, message),
});

function paidFields(identity: PaidCheckoutFields['caller'], a: ReturnType<typeof authorizedOf>): PaidCheckoutFields {
  const {session} = a;
  const receiptJws = session.payment_receipt_jws;
  const mandateJws = session.payment_mandate_jws;
  if (!receiptJws) {
    throw new LanePaymentsError(502, 'authorized checkout session is missing payment_receipt_jws', undefined, {code: 'internal'});
  }
  if (!mandateJws) {
    throw new LanePaymentsError(502, 'authorized checkout session is missing payment_mandate_jws', undefined, {code: 'internal'});
  }
  return {
    caller: identity,
    ...(a.customerId ? {customerId: a.customerId} : {}),
    mandate: decodeOpenPaymentMandate(mandateJws),
    paymentReceipt: new PaymentReceiptMandate({
      ...(decodeJwtPayload(receiptJws) as unknown as ConstructorParameters<typeof PaymentReceiptMandate>[0]),
      jws: receiptJws,
    }),
    checkout: a.checkout,
    buyer: a.buyer,
    authorization: a.authorization ?? null,
  };
}

/** Answers the `line_tools` claims of `lineTools`, in the order of their line item ids, as Lane signs them. */
export const lineToolClaims = (lineTools: readonly LineTool[]): CartMandateLineTool[] =>
  lineTools
    .map((l) => ({line_item_id: l.lineItemId, tool_name: l.tool, contract_hash: l.contractHash}))
    .sort((a, b) => (a.line_item_id < b.line_item_id ? -1 : a.line_item_id > b.line_item_id ? 1 : 0));

/**
 * Answers the tool binding of `options`: its tool and the hash of its arguments (`{}` when it names none), with
 * `contractHash` when a wrapper tool passes one, or `undefined` when it names no tool. Throws `TypeError` for `args`
 * without `tool`.
 */
export function bindingOf(options: {tool?: string; args?: unknown}, contractHash?: string): ToolBinding | undefined {
  if (options.tool === undefined) {
    if (options.args !== undefined) throw new TypeError('a tool binding with args requires tool');
    return undefined;
  }
  return {tool: options.tool, argsHash: argsHash(options.args ?? {}), ...(contractHash ? {contractHash} : {})};
}

/**
 * Freezes the quote `quoteId` of the resolved caller and answers the frozen quote: the checkout id that the freeze
 * minted and the signed CartMandate. It binds the tool of `options`, with the contract hash of a wrapper tool when a
 * wrapper passes one; a raw call sends none. A shared cart of wrapper tools binds `lineTools`, one tool and contract
 * hash per line, in place of one tool. The cart accepts the payment methods of `options.supportedPaymentMethods`, which
 * must be methods of the merchant (else `TypeError`), or the merchant's methods. A repeat with the same lines and
 * binding answers the same frozen quote with `duplicate: true`.
 */
export async function freezeQuote<Args>(
  on: ActingCaller,
  quoteId: string,
  options: FreezeOptions<Args>,
  contractHash?: string,
  lineTools?: readonly LineTool[],
): Promise<FrozenQuote | QuoteRefused> {
  const binding = bindingOf(options, contractHash);
  const lines = freezeLinesOf(quoteId, options);
  if (!on.ok) return quoteRefused(on.errorCode, on.message);
  const {client, caller} = on;
  const methods =
    options.supportedPaymentMethods !== undefined
      ? narrowedPaymentMethods(client.supportedPaymentMethods, options.supportedPaymentMethods, 'supportedPaymentMethods', 'freeze', client.provider)
      : client.supportedPaymentMethods;
  const resource = options.resource !== undefined || client.explicitResource ? client.merchant.resolveResource(options.resource) : undefined;
  const call = {
    lines,
    supportedPaymentMethods: paymentMethodsWire(methods),
    ...(binding ? {binding} : {}),
    ...(lineTools?.length ? {lineTools} : {}),
    ...(resource ? {resource} : {}),
    ...(options.requiredBuyerFields ? {requiredBuyerFields: options.requiredBuyerFields} : {}),
    ...(options.maximumTotalCents !== undefined ? {maximumTotalCents: options.maximumTotalCents} : {}),
    ...(options.expiresInSeconds !== undefined ? {expiresInSeconds: options.expiresInSeconds} : {}),
    ...(options.quoteExtensions ? {quoteExtensions: options.quoteExtensions} : {}),
    ...(options.newCheckout ? {newCheckout: true} : {}),
    ...(client.clientSigning ? {clientSigning: true} : {}),
  };
  const cartLines = lines !== 'stored' && 'lineItems' in lines ? callLines(lines) : undefined;
  const budget = lines !== 'stored' && 'budget' in lines ? lines.budget : undefined;
  const cart = cartCheckFor(client, {
    resource: (resource ?? client.merchant.resource).href,
    sub: caller.sub,
    ...(binding ? {tool: binding.tool, argsHash: binding.argsHash} : {}),
    ...(binding?.contractHash ? {contractHash: binding.contractHash} : {}),
    ...(lineTools?.length ? {lineTools: lineToolClaims(lineTools)} : {}),
    ...(cartLines ? {lines: cartLines} : {}),
    ...(options.maximumTotalCents !== undefined ? {budgetCents: options.maximumTotalCents} : {}),
    ...(budget ? {expectedTotalCents: budget.expectedTotalCents} : {}),
    ...(budget?.description !== undefined ? {description: budget.description} : {}),
    ...(options.requiredBuyerFields ? {requiredBuyerFields: options.requiredBuyerFields} : {}),
    quoteExtensions: options.quoteExtensions,
    ...(options.expiresInSeconds !== undefined ? {expiresInSeconds: options.expiresInSeconds} : {}),
    supportedPaymentMethods: methods,
  });
  const send = (signedMandates?: readonly SignedMandate[]) =>
    client.rpc.quote.freezeQuote(freezeFields(quoteId, caller, {...call, ...(signedMandates ? {signedMandates} : {})}));
  const o = settled(await withClientSigning(client, {name: 'FreezeQuote', field: 'freeze_quote'}, send, () => ({cart})));
  return o.case === 'refused' ? quoteRefused(o.errorCode, o.message) : frozenOf(o.value);
}

/**
 * Opens the checkout `checkoutId` of a frozen quote for the resolved caller: answers the paid answer that `paid`
 * builds once the buyer approved, the handoff with `args` added back while the buyer has yet to approve, or a refusal.
 * `binding` must equal the binding of the frozen CartMandate. The tool arguments never leave the merchant.
 */
export async function openCheckout<P>(
  on: ActingCaller,
  checkoutId: string,
  binding: ToolBinding | undefined,
  options: Pick<CheckoutOptions, 'customerId'>,
  args: unknown,
  paid: (fields: PaidCheckoutFields) => P,
): Promise<QuoteNotAdmitted | P> {
  if (!on.ok) return quoteRefused(on.errorCode, on.message);
  const {client, caller} = on;
  const res = await client.rpc.checkout.openCheckout({
    checkoutId,
    actor: ACTOR.toProto(caller),
    ...(binding ? {toolBinding: toolBindingFields(binding)} : {}),
    ...(options.customerId !== undefined ? {customerId: options.customerId} : {}),
  });
  const o = settled(res.outcome);
  if (o.case === 'refused') return quoteRefused(o.errorCode, o.message);
  if (o.case === 'authorized') return paid(paidFields(caller, authorizedOf(o.value)));
  const handoff = handoffOf(o.value, args, client.supportedPaymentMethods);
  return {paid: false, stage: 'handoff', handoff, response: plainOutboundResult(handoff)};
}
