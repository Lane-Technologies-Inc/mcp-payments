/**
 * @file The fixed-price form of `lane.paidTool`, with one quote per tool name and arguments. `variable-paid-tool.ts`
 * has the metered and variable forms.
 */

import {FixedPrice} from '../line-items/prices.js';
import {
  isDiscountLineItem,
  type LineItemDefinition,
  type LineItemDefinitionInput,
  type LineItemInput,
} from '../line-items/line-items.js';
import type {AuthorizationSummary} from '../checkout/checkout.js';
import {computeProofHash} from '../checkout/delivery.js';
import type {CallerIdentity} from '../checkout/identities.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import {normalizeToolResult, type McpToolResult, type ToolReturn} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {BuyerField} from '../lib/proto.js';
import type {PaymentMethod} from '../transport/providers.js';
import {decodeCartMandateJws} from '../mandates/cart-mandate.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {PaymentReceiptMandate} from '../mandates/receipts.js';
import {argsHash, callerOf, deriveActor, refusalResult} from './base.js';
import type {CallerClient} from './clients.js';
import {GUEST_REF, GuestCaller, SANDBOX_TRY, requestMeta, type GuestScope} from './guest.js';
import {bindingOf, freezeQuote, openCheckout} from './freeze-checkout.js';
import {PaidCheckout, PaymentNotAdmitted, closeWithRetry, type QuoteCancelOptions} from './quote.js';
import type {CancelCheckoutResult} from './settlement.js';

/** A value of a definition, or a function of the tool arguments that answers it. */
type OfArgs<Args, T> = T | ((args: Args) => T);

/**
 * The definition of a fixed-price `lane.paidTool`. `name`, `description`, `inputSchema` and `annotations` must match
 * the listed tool, whose contract hash the cart binds.
 */
export type PaidToolDefinition<Args> = {
  name: string;
  description?: string;
  /** The JSON Schema of the arguments, as the server lists it in `tools/list`. */
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** The price of the whole line, in integer cents `>= 0` or `price.fixed`, or a function of the arguments. */
  price: OfArgs<Args, number | FixedPrice>;
  /** A catalog line item id or an inline line item. Without it, the line is built from `name`. */
  item?: OfArgs<Args, string | LineItemDefinition | LineItemDefinitionInput>;
  /**
   * The payment methods that the carts of this tool accept: methods of the `supportedPaymentMethods` of
   * `createLanePayments` (else `lane.paidTool` throws `TypeError`). Default: every method of the merchant.
   */
  supportedPaymentMethods?: readonly PaymentMethod[];
  requiredBuyerFields?: readonly BuyerField[];
};

/** What a fixed-price `lane.paidTool` handler receives beside the arguments. */
export type PaidToolCall = {
  readonly caller: CallerIdentity;
  /** The authorized checkout of this call. */
  readonly quote: PaidCheckout;
  /** The quote id, `<tool>:<args hash>`. */
  readonly quoteId: string;
  readonly checkoutId: string;
  /** The latest `Checkout` snapshot of `quote`. */
  readonly checkout: PaidCheckout['snapshot'];
  /** The buyer-signed open payment mandate. */
  readonly mandate: OpenPaymentMandate;
  /** The processor-signed payment receipt of the authorization. */
  readonly paymentReceipt: PaymentReceiptMandate;
  /** The admission state of the authorization window, or `null` when the processor does not report it. */
  readonly authorization: AuthorizationSummary | null;
  /** The fields that the buyer disclosed, or `null` when the cart requested none. */
  readonly buyer: BuyerInfo | null;
  /** Reads the checkout from the processor and updates `checkout`. */
  get(): ReturnType<PaidCheckout['get']>;
  /** Cancels the checkout and releases its hold. The wrapper then neither bills nor closes it. */
  cancel(options?: QuoteCancelOptions): Promise<CancelCheckoutResult>;
};

/** The handler of a `lane.paidTool`. It runs only after authorization, and may return a string or plain JSON. */
export type PaidToolHandler<Args> = (args: Args, paid: PaidToolCall) => Promise<ToolReturn> | ToolReturn;

const valueOf = <Args, T>(v: OfArgs<Args, T> | undefined, args: Args): T | undefined =>
  typeof v === 'function' ? (v as (a: Args) => T)(args) : v;

function resolveFixedPrice<Args>(definition: PaidToolDefinition<Args>, args: Args): FixedPrice {
  const raw = valueOf(definition.price, args);
  if (typeof raw === 'number') {
    return new FixedPrice({amount_cents: raw});
  }
  if (raw instanceof FixedPrice) {
    return raw;
  }
  throw new TypeError(
    `paid tool "${definition.name}" takes a fixed price (integer cents or price.fixed), a price.metered or a price.variable; use lane.tool or a Quote handle for recurring, budget-only, or per-argument variable quotes`,
  );
}

function resolveFixedLineItems<Args>(
  definition: PaidToolDefinition<Args>,
  args: Args,
): readonly LineItemInput[] {
  const fixedPrice = resolveFixedPrice(definition, args);
  const item = valueOf(definition.item, args);
  if (item !== undefined && typeof item !== 'string' && isDiscountLineItem(item)) {
    throw new TypeError(
      `paid tool "${definition.name}" does not accept a DiscountLineItem directly; use lane.tool or a Quote handle for multi-line or discounted quotes`,
    );
  }
  return item !== undefined
    ? [{item, price: fixedPrice}]
    : [{id: `tool:${definition.name}`, title: definition.name, price: fixedPrice}];
}

// One MCP process can build a new server for every request. Keep this guard across those instances.
const guestRetries = new Set<string>();

/**
 * Answers the MCP handler of a fixed-price paid tool. It freezes the price, with a new checkout when the old one is
 * closed or stale, and opens the checkout. Without approval it answers the handoff or the refusal, and runs no handler.
 * After the handler succeeds, it bills the fixed line and closes with delivery proof. It cancels the checkout for an
 * `isError` result, and for a thrown error other than `PaymentNotAdmitted`.
 */
export function paidTool<Args, Ctx>(
  resolve: (extra: Ctx) => CallerIdentity | GuestCaller | null | undefined | Promise<CallerIdentity | GuestCaller | null | undefined>,
  clientOf: (caller: CallerIdentity | null | undefined) => CallerClient,
  definition: PaidToolDefinition<Args>,
  handler: PaidToolHandler<Args>,
  contractHash: string | (() => Promise<string>),
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  return async (args, extra) => {
    const meta = requestMeta(extra);
    const trial = meta[SANDBOX_TRY] === true;
    const retry = trial ? meta['lane/checkoutId'] : undefined;
    const resolvedContractHash = typeof contractHash === 'function' ? await contractHash() : contractHash;
    const quoteId = `${definition.name}:${await argsHash(args)}`;
    const caller = await resolve(extra);
    const guest = caller instanceof GuestCaller ? await caller.scope(meta[GUEST_REF], quoteId, resolvedContractHash) : undefined;
    if (guest === null || (guest && retry !== undefined && retry !== guest.checkoutId)) {
      return refusalResult('caller_unauthenticated', 'Invalid or expired guest checkout reference');
    }
    const client = clientOf(caller instanceof GuestCaller ? guest?.caller : caller);
    const id = guest?.checkoutId;
    if (!id) return execute(args, client, quoteId, resolvedContractHash, guest, trial, retry);
    if (guestRetries.has(id)) return refusalResult('approval_replayed', 'This guest checkout is already in progress.');
    guestRetries.add(id);
    try {
      return await execute(args, client, quoteId, resolvedContractHash, guest, trial, retry);
    } finally {
      guestRetries.delete(id);
    }
  };

  async function execute(
    args: Args,
    client: CallerClient,
    quoteId: string,
    resolvedContractHash: string,
    guest: GuestScope | undefined,
    trial: boolean,
    retry: unknown,
  ) {
    const on = await callerOf(client);
    const bound = {tool: definition.name, args};
    let target: string;
    let guestRef: string | undefined;
    if (guest?.checkoutId !== undefined) {
      target = guest.checkoutId;
      guestRef = guest.ref;
    } else {
      const frozen = await freezeQuote(
        on,
        quoteId,
        {
          ...bound,
          lineItems: resolveFixedLineItems(definition, args),
          ...(definition.requiredBuyerFields?.length ? {requiredBuyerFields: definition.requiredBuyerFields} : {}),
          ...(definition.supportedPaymentMethods ? {supportedPaymentMethods: definition.supportedPaymentMethods} : {}),
          newCheckout: retry === undefined,
        },
        resolvedContractHash,
      );
      if ('stage' in frozen) return frozen.response;
      if (trial && decodeCartMandateJws(frozen.cartMandateJws).environment !== 'sandbox') {
        return refusalResult('environment_mismatch', 'try requires a sandbox cart');
      }
      target = frozen.checkoutId;
      if (retry !== undefined && retry !== target) return refusalResult('quote_changed', 'Expected the original sandbox checkout');
      guestRef = await guest?.sign(frozen);
    }
    const opened = await openCheckout(
      on,
      target,
      await bindingOf(bound, resolvedContractHash),
      {},
      args,
      (fields) => deriveActor(client, new PaidCheckout(fields)),
    );
    if (!opened.paid) {
      if (opened.stage !== 'handoff' || (!guestRef && !trial)) return opened.response;
      return {
        ...opened.response,
        _meta: {
          ...(guestRef ? {[GUEST_REF]: guestRef} : {}),
          ...(trial ? {[SANDBOX_TRY]: {checkout_id: target, approval_url: opened.handoff.wallets.find(w => w.approval_url)?.approval_url}} : {}),
        },
      };
    }

    if (trial && (opened.checkoutId !== retry || opened.snapshot.cart.environment !== 'sandbox')) {
      return refusalResult('environment_mismatch', 'try requires approval of the original sandbox checkout');
    }

    let settledManually = false;

    const cancelCall = async (options: QuoteCancelOptions = {}): Promise<CancelCheckoutResult> => {
      const res = await opened.cancel(options);
      if (res.ok) settledManually = true;
      return res;
    };

    const autoCancel = (failure?: unknown) =>
      opened.cancel().catch((cause: unknown) => {
        throw failure === undefined
          ? cause
          : new AggregateError([failure, cause], `the handler of "${definition.name}" failed, and the cancel of its checkout failed`);
      });

    const paidCall: PaidToolCall = {
      caller: opened.caller,
      quote: opened,
      quoteId: opened.quoteId,
      checkoutId: opened.checkoutId,
      get checkout() {
        return opened.snapshot;
      },
      mandate: opened.mandate,
      paymentReceipt: opened.paymentReceipt,
      authorization: opened.authorization,
      buyer: opened.buyer,
      get: () => opened.get(),
      cancel: cancelCall,
    };

    let output: McpToolResult;
    try {
      output = normalizeToolResult(await handler(args, paidCall));
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      if (!settledManually) await autoCancel(err);
      throw err;
    }
    if (settledManually) return output;
    if (output.isError) {
      await autoCancel();
      return output;
    }

    const checkoutId = opened.checkoutId;
    try {
      for (const line of opened.snapshot.cart.line_items) {
        if (line.price.type === 'fixed') await opened.emitCharge({lineItemId: line.id, idempotencyKey: `${checkoutId}:${line.id}`});
      }
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      throw err;
    }

    const orderId = `ord_${checkoutId}`;
    const closed = await closeWithRetry(opened, {
      orderId,
      proofHash: await computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue}),
      content: output.content,
      ...(output.structuredContent ? {structuredContent: output.structuredContent} : {}),
    });
    if (!closed.ok) return closed.response;
    if (!trial) return output;
    return {
      ...output,
      _meta: {
        ...output._meta,
        [SANDBOX_TRY]: {
          checkout_id: closed.checkout.checkoutId,
          order_id: closed.checkout.order?.orderId ?? orderId,
          items: opened.snapshot.cart.line_items.map(line => line.title),
          total_cents: closed.checkout.order?.chargedTotalCents ?? opened.snapshot.cart.expected_total_cents,
        },
      },
    };
  }
}
