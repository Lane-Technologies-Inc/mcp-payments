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
import {RecordStatus} from '../definitions.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import {normalizeToolResult, type McpToolResult, type ToolReturn} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {BuyerField} from '../lib/proto.js';
import {randomUuidWeb} from '../lib/web-crypto.js';
import type {PaymentMethod} from '../transport/providers.js';
import {decodeCartMandateJws} from '../mandates/cart-mandate.js';
import type {OpenPaymentMandate} from '../mandates/open-payment-mandate.js';
import type {PaymentReceiptMandate} from '../mandates/receipts.js';
import {actingOf, argsHash, callerOf, deriveActor, refusalResult} from './base.js';
import {emitCharge} from './charges.js';
import type {CallerClient} from './clients.js';
import {GUEST_REF, GuestCaller, SANDBOX_TRY, requestMeta, type GuestScope} from './guest.js';
import {bindingOf, freezeQuote, openCheckout, type QuoteNotAdmitted} from './freeze-checkout.js';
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
  /**
   * Aborts when the handler passes `PAID_TOOL_HANDLER_DEADLINE_SECONDS`. The wrapper then cancels the checkout and
   * bills nothing, so stop the work and deliver nothing.
   */
  readonly signal: AbortSignal;
  /** Reads the checkout from the processor and updates `checkout`. */
  get(): ReturnType<PaidCheckout['get']>;
  /** Cancels the checkout and releases its hold, so the claim of the fixed line is never captured. The wrapper then does not close it. */
  cancel(options?: QuoteCancelOptions): Promise<CancelCheckoutResult>;
};

/**
 * The handler of a `lane.paidTool`. It runs only after authorization and a new claim of the fixed line, at most once
 * per approval, and may return a string or plain JSON.
 */
export type PaidToolHandler<Args> = (args: Args, paid: PaidToolCall) => Promise<ToolReturn> | ToolReturn;

/**
 * The seconds that the claim of a fixed-price checkout refuses a repeat call. After them, a repeat cancels the checkout
 * and asks for a new approval.
 */
export const PAID_TOOL_CLAIM_LEASE_SECONDS = 900;

/**
 * The seconds that the handler of a fixed-price checkout has, from the start of its claim. It is shorter than the
 * lease, so a call that finds an expired lease never cancels a checkout whose handler can still be billed.
 */
export const PAID_TOOL_HANDLER_DEADLINE_SECONDS = PAID_TOOL_CLAIM_LEASE_SECONDS - 60;

const refusedWithRetry = (message: string, retryAfterSeconds: number): McpToolResult => ({
  isError: true,
  content: [{type: 'text', text: JSON.stringify({error: 'approval_replayed', message, retry_after_seconds: retryAfterSeconds})}],
});

const EXPIRED_PAYMENT_RECEIPT = 'AP2 PaymentReceipt has expired';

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
 * After approval it claims the approval first: it bills each fixed line under `<checkoutId>:<line.id>`, with a nonce of
 * the call in `reason`, and runs the handler only when Lane records the charge as new or answers the receipt that
 * carries that nonce. A repeat of the claim by another call within `PAID_TOOL_CLAIM_LEASE_SECONDS` of its charge
 * receipt answers `approval_replayed` with `retry_after_seconds`. After the lease it cancels the checkout and answers
 * the handoff of a new one. It does the same when `OpenCheckout` refuses the payment receipt as expired and the
 * processor answers no claim of another call within the lease. A guest reference or a sandbox `try` retry names one
 * checkout, so there it cancels and answers `checkout_closed`, never another checkout. The handler has
 * `PAID_TOOL_HANDLER_DEADLINE_SECONDS` from the start of the claim: after them the wrapper aborts `paid.signal`,
 * cancels the checkout and answers `checkout_closed`. After the handler succeeds, it closes with delivery proof, and
 * answers `checkout_closed` when the checkout is no longer authorized then. It cancels the checkout for an `isError`
 * result and for a thrown error. For a thrown `PaymentNotAdmitted` it then answers the refusal, or `checkout_closed` in
 * place of a handoff. `options.now` answers the Unix seconds of the lease clock.
 */
export function paidTool<Args, Ctx>(
  resolve: (extra: Ctx) => CallerIdentity | GuestCaller | null | undefined | Promise<CallerIdentity | GuestCaller | null | undefined>,
  clientOf: (caller: CallerIdentity | null | undefined) => CallerClient,
  definition: PaidToolDefinition<Args>,
  handler: PaidToolHandler<Args>,
  contractHash: string | (() => Promise<string>),
  options?: {now?: () => number},
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  const now = options?.now ?? (() => Math.floor(Date.now() / 1000));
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
    const claim = `paid_tool_claim:${randomUuidWeb()}`;
    const pinned = guest?.checkoutId !== undefined || retry !== undefined;

    /** One checkout of the call: its id, the guest reference of its handoff, and the answer of `OpenCheckout`. */
    type Attempt<O> = {target: string; guestRef: string | undefined; opened: O};

    const attempt = async (): Promise<McpToolResult | Attempt<QuoteNotAdmitted | PaidCheckout>> => {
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
      return {target, guestRef, opened};
    };

    const notAdmitted = ({target, guestRef, opened}: Attempt<QuoteNotAdmitted>): McpToolResult => {
      if (opened.stage !== 'handoff' || (!guestRef && !trial)) return opened.response;
      return {
        ...opened.response,
        _meta: {
          ...(guestRef ? {[GUEST_REF]: guestRef} : {}),
          ...(trial ? {[SANDBOX_TRY]: {checkout_id: target, approval_url: opened.handoff.wallets.find(w => w.approval_url)?.approval_url}} : {}),
        },
      };
    };

    const replace = async (stale: string, cancel: () => Promise<CancelCheckoutResult>): Promise<McpToolResult> => {
      const cancelled = await cancel();
      if (!cancelled.ok) return cancelled.response;
      if (pinned) {
        return refusalResult(
          'checkout_closed',
          `the claim lease of checkout "${stale}" ended, and the checkout was cancelled with nothing captured; call "${definition.name}" again without ${guest ? 'the guest reference' : 'the checkout id'} for a new approval`,
        );
      }
      const next = await attempt();
      if (!('opened' in next)) return next;
      if (!next.opened.paid) return notAdmitted({...next, opened: next.opened});
      return refusalResult(
        'approval_replayed',
        `the claim lease of checkout "${stale}" ended, and checkout "${next.opened.checkoutId}" replaced it; retry the call`,
      );
    };

    const first = await attempt();
    if (!('opened' in first)) return first;
    if (!first.opened.paid) {
      const {target} = first;
      const refused = notAdmitted({...first, opened: first.opened});
      if (first.opened.stage !== 'refused' || first.opened.errorCode !== 'payment_receipt_invalid') return refused;
      if (!first.opened.message.startsWith(EXPIRED_PAYMENT_RECEIPT)) return refused;
      const stored = await client.getCheckout(target);
      if (stored?.state !== 'authorized') return refused;
      const acting = await actingOf(client);
      for (const line of stored.cart.line_items.filter((l) => l.price.type === 'fixed')) {
        const billed = await emitCharge(
          acting,
          {checkoutId: target, lineItemId: line.id, idempotencyKey: `${target}:${line.id}`, reason: claim},
          {checkout: stored},
        );
        if (billed.status === RecordStatus.Refused) return refused;
        if (billed.status !== RecordStatus.Recorded || billed.kind !== 'charge' || !billed.duplicate || billed.receipt.reason === claim) continue;
        if (now() - billed.receipt.iat < PAID_TOOL_CLAIM_LEASE_SECONDS) return refused;
      }
      return replace(target, () => client.cancel({checkoutId: target, reason: 'claim_lease_expired'}));
    }
    const opened = first.opened;

    if (trial && (opened.checkoutId !== retry || opened.snapshot.cart.environment !== 'sandbox')) {
      return refusalResult('environment_mismatch', 'try requires approval of the original sandbox checkout');
    }

    const checkoutId = opened.checkoutId;
    const fixedLines = opened.snapshot.cart.line_items.filter((line) => line.price.type === 'fixed');
    if (fixedLines.length === 0) {
      return refusalResult('charge_invalid', `checkout "${checkoutId}" of the fixed paid tool "${definition.name}" has no fixed line item to bill`);
    }

    const acting = await actingOf(opened);
    let authorization = opened.authorization;
    const claimStarted = now();
    for (const line of fixedLines) {
      const billed = await emitCharge(
        acting,
        {checkoutId, lineItemId: line.id, idempotencyKey: `${checkoutId}:${line.id}`, reason: claim},
        {checkout: opened.snapshot},
      );
      if (billed.status !== RecordStatus.Recorded) return billed.response;
      if (billed.authorization !== null) authorization = billed.authorization;
      if (!billed.duplicate) continue;
      if (billed.kind !== 'charge') {
        return refusedWithRetry(`another call of "${definition.name}" already claimed checkout "${checkoutId}"`, PAID_TOOL_CLAIM_LEASE_SECONDS);
      }
      if (billed.receipt.reason === claim) continue;
      const leaseLeft = billed.receipt.iat + PAID_TOOL_CLAIM_LEASE_SECONDS - now();
      if (leaseLeft <= 0) return replace(checkoutId, () => opened.cancel({reason: 'claim_lease_expired'}));
      return refusedWithRetry(
        `another call of "${definition.name}" already claimed checkout "${checkoutId}"; that call delivers, or the claim ends in ${leaseLeft} seconds and the next call asks for a new approval`,
        leaseLeft,
      );
    }

    let settledManually = false;

    const cancelCall = async (cancelOptions: QuoteCancelOptions = {}): Promise<CancelCheckoutResult> => {
      const res = await opened.cancel(cancelOptions);
      if (res.ok) settledManually = true;
      return res;
    };

    const autoCancel = (failure?: unknown) =>
      opened.cancel().catch((cause: unknown) => {
        throw failure === undefined
          ? cause
          : new AggregateError([failure, cause], `the handler of "${definition.name}" failed, and the cancel of its checkout failed`);
      });

    const deadline = new AbortController();

    const paidCall: PaidToolCall = {
      caller: opened.caller,
      quote: opened,
      quoteId: opened.quoteId,
      checkoutId,
      get checkout() {
        return opened.snapshot;
      },
      mandate: opened.mandate,
      paymentReceipt: opened.paymentReceipt,
      authorization,
      buyer: opened.buyer,
      signal: deadline.signal,
      get: () => opened.get(),
      cancel: cancelCall,
    };

    const late = Symbol('late');
    const running = (async () => handler(args, paidCall))();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeLeft = new Promise<typeof late>((resolve) => {
      timer = setTimeout(() => resolve(late), Math.max(0, PAID_TOOL_HANDLER_DEADLINE_SECONDS - (now() - claimStarted)) * 1000);
    });
    let output: McpToolResult | undefined;
    try {
      const done = await Promise.race([running, timeLeft]);
      if (done !== late) output = normalizeToolResult(done);
    } catch (err) {
      if (!settledManually) await autoCancel(err);
      if (!(err instanceof PaymentNotAdmitted)) throw err;
      if (err.status === RecordStatus.Refused) return err.result;
      return refusalResult(
        'checkout_closed',
        `the handler of "${definition.name}" asked for an approval (${err.status}) that a fixed paid tool cannot use; checkout "${checkoutId}" was cancelled with nothing captured, and the next call asks for a new approval`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (output === undefined) {
      deadline.abort(new Error(`the handler of "${definition.name}" passed its deadline of ${PAID_TOOL_HANDLER_DEADLINE_SECONDS} seconds`));
      if (!settledManually) {
        const cancelled = await opened.cancel({reason: 'handler_deadline_exceeded'});
        if (!cancelled.ok) return cancelled.response;
      }
      return refusalResult(
        'checkout_closed',
        `the handler of "${definition.name}" did not finish in ${PAID_TOOL_HANDLER_DEADLINE_SECONDS} seconds; checkout "${checkoutId}" was cancelled with nothing captured, and the next call asks for a new approval`,
      );
    }
    if (settledManually) return output;
    if (output.isError) {
      await autoCancel();
      return output;
    }

    const orderId = `ord_${checkoutId}`;
    const closed = await closeWithRetry(opened, {
      orderId,
      proofHash: await computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue}),
      content: output.content,
      ...(output.structuredContent ? {structuredContent: output.structuredContent} : {}),
    });
    if (!closed.ok) {
      if (closed.errorCode !== 'checkout_not_approved' && closed.errorCode !== 'checkout_closed') return closed.response;
      return refusalResult(
        'checkout_closed',
        `"${definition.name}" delivered, but checkout "${checkoutId}" was no longer authorized at the close, so nothing was billed and the result is not returned; the next call asks for a new approval`,
      );
    }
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
