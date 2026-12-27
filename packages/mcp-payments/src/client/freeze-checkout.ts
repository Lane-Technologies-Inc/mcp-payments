/**
 * @file The two steps that take a quote to an authorized checkout: freeze the quote, then open its checkout.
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
import type {RefusalCode, SignedMandate} from '../lib/proto.js';
import type {CartMandateLineTool} from '../mandates/cart-mandate.js';
import {decodeOpenPaymentMandate, type OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {PaymentReceiptMandate} from '../mandates/receipts.js';
import {LanePaymentsError} from '../transport/connect.js';
import {
  argsHash,
  callLines,
  cartCheckFor,
  handoffOf,
  plainOutboundResult,
  refusalResult,
  settled,
  verifyProcessorPaymentReceipt,
  withClientSigning,
  type ActingCaller,
  type LaneClient,
} from './base.js';
import {narrowedPaymentMethods, paymentMethodsWire} from './payment-methods.js';

/** The fields of a paid answer. `authorization` is null when the processor does not report the window. */
export type PaidCheckoutFields = {
  caller: CallerIdentity;
  customerId?: string;
  mandate: OpenPaymentMandate;
  paymentReceipt: PaymentReceiptMandate;
  checkout: Checkout;
  buyer: BuyerInfo | null;
  authorization: AuthorizationSummary | null;
};

/** The answer of `checkout` while the buyer has yet to approve. */
export type ApprovalHandoff = {
  paid: false;
  stage: 'handoff';
  handoff: CheckoutHandoffPayload;
  response: McpToolResult;
};

/** The answer of a refused `freeze` or `checkout`, with its MCP error result. */
export type QuoteRefused = {
  paid: false;
  stage: 'refused';
  errorCode: RefusalCode;
  message: string;
  response: McpToolResult;
};

/** An answer that is not paid: a handoff or a refusal. */
export type QuoteNotAdmitted = ApprovalHandoff | QuoteRefused;

/** Builds a `QuoteRefused` with its MCP error result. */
export const quoteRefused = (errorCode: RefusalCode, message: string): QuoteRefused => ({
  paid: false,
  stage: 'refused',
  errorCode,
  message,
  response: refusalResult(errorCode, message),
});

async function paidFields(
  client: LaneClient,
  expectedCheckoutId: string,
  identity: PaidCheckoutFields['caller'],
  a: ReturnType<typeof authorizedOf>,
): Promise<PaidCheckoutFields> {
  const {session} = a;
  const receiptJws = session.payment_receipt_jws;
  const mandateJws = session.payment_mandate_jws;
  if (!receiptJws) {
    throw new LanePaymentsError(502, 'authorized checkout session is missing payment_receipt_jws', undefined, {code: 'internal'});
  }
  if (!mandateJws) {
    throw new LanePaymentsError(502, 'authorized checkout session is missing payment_mandate_jws', undefined, {code: 'internal'});
  }
  if (a.checkout.checkoutId !== expectedCheckoutId || session.checkout_id !== expectedCheckoutId) {
    throw new LanePaymentsError(502, 'authorized checkout_id does not match requested checkout', undefined, {code: 'internal'});
  }
  const cart = a.checkout.cart;
  if (cart.checkout_id !== expectedCheckoutId) {
    throw new LanePaymentsError(502, 'authorized cart mandate checkout_id does not match requested checkout', undefined, {code: 'internal'});
  }
  let mandate: OpenPaymentMandate;
  try {
    mandate = decodeOpenPaymentMandate(mandateJws);
  } catch (err) {
    throw new LanePaymentsError(
      502,
      `authorized payment_mandate_jws is malformed: ${err instanceof Error ? err.message : 'invalid JWS'}`,
      undefined,
      {code: 'internal'},
    );
  }
  if (mandate.checkout_id !== expectedCheckoutId) {
    throw new LanePaymentsError(502, 'authorized payment mandate checkout_id does not match requested checkout', undefined, {code: 'internal'});
  }
  if (mandate.constraints?.['payment.reference']?.conditional_transaction_id !== cart.cart_hash) {
    throw new LanePaymentsError(502, 'authorized payment mandate cart_hash does not match checkout cart_hash', undefined, {code: 'internal'});
  }
  if (typeof mandate.jti !== 'string' || mandate.jti.trim() === '') {
    throw new LanePaymentsError(502, 'authorized payment mandate is missing jti', undefined, {code: 'internal'});
  }
  const paymentReceipt = await verifyProcessorPaymentReceipt(client, receiptJws, {audience: cart.iss});
  if (paymentReceipt.payment_mandate_id !== mandate.jti) {
    throw new LanePaymentsError(502, 'authorized payment receipt payment_mandate_id does not match payment mandate', undefined, {code: 'internal'});
  }
  if (paymentReceipt.payment_method_details.cart_hash !== cart.cart_hash) {
    throw new LanePaymentsError(502, 'authorized payment receipt cart_hash does not match checkout cart_hash', undefined, {code: 'internal'});
  }
  if (
    paymentReceipt.payment_method_details.checkout_id !== undefined &&
    paymentReceipt.payment_method_details.checkout_id !== expectedCheckoutId
  ) {
    throw new LanePaymentsError(502, 'authorized payment receipt checkout_id does not match requested checkout', undefined, {code: 'internal'});
  }
  return {
    caller: identity,
    ...(a.customerId ? {customerId: a.customerId} : {}),
    mandate,
    paymentReceipt,
    checkout: a.checkout,
    buyer: a.buyer,
    authorization: a.authorization ?? null,
  };
}

/** Answers the `line_tools` claims of `lineTools`, sorted by line item id, as Lane signs them. */
const lineToolClaims = (lineTools: readonly LineTool[]): CartMandateLineTool[] =>
  lineTools
    .map((l) => ({line_item_id: l.lineItemId, tool_name: l.tool, contract_hash: l.contractHash}))
    .sort((a, b) => (a.line_item_id < b.line_item_id ? -1 : a.line_item_id > b.line_item_id ? 1 : 0));

/**
 * Answers the tool binding of `options`, with the hash of its arguments, or of `{}` when it names none. Answers
 * `undefined` when it names no tool. Throws `TypeError` for `args` without `tool`.
 */
export async function bindingOf(options: {tool?: string; args?: unknown}, contractHash?: string): Promise<ToolBinding | undefined> {
  if (options.tool === undefined) {
    if (options.args !== undefined) throw new TypeError('a tool binding with args requires tool');
    return undefined;
  }
  return {tool: options.tool, argsHash: await argsHash(options.args ?? {}), ...(contractHash ? {contractHash} : {})};
}

/**
 * Freezes the quote `quoteId` of the caller and answers its checkout id and signed CartMandate. A wrapper tool passes
 * its `contractHash`. A shared cart passes `lineTools`, one tool and contract hash per line, in place of one tool. The
 * cart accepts `options.supportedPaymentMethods`, by default every method of the merchant. Throws `TypeError` for a
 * method that the merchant does not support. A repeat with the same lines and binding answers the same frozen quote
 * with `duplicate: true`.
 */
export async function freezeQuote<Args>(
  on: ActingCaller,
  quoteId: string,
  options: FreezeOptions<Args>,
  contractHash?: string,
  lineTools?: readonly LineTool[],
): Promise<FrozenQuote | QuoteRefused> {
  const binding = await bindingOf(options, contractHash);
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
 * Opens the checkout of a frozen quote. Answers what `paid` builds once the buyer approved, the handoff with `args`
 * added back until then, or a refusal. `binding` must equal the binding of the frozen CartMandate. Lane gets the hash
 * of the tool arguments, never the arguments.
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
  if (o.case === 'authorized') return paid(await paidFields(client, checkoutId, caller, authorizedOf(o.value)));
  const handoff = handoffOf(o.value, args, client.supportedPaymentMethods, client.provider);
  return {paid: false, stage: 'handoff', handoff, response: plainOutboundResult(handoff)};
}
