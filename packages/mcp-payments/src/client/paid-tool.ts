/**
 * @file `paidTool`, the tool wrapper that `lane.paidTool` answers, and `PaymentNotAdmitted`, the signal that its
 * `charge` throws. Part of the `client` area. It imports no MCP server library: the handler it answers takes the
 * arguments and the request context and answers an MCP tool result.
 */

import type {CartLinePrice} from '../catalog/prices.js';
import type {Product, ProductInput, ProductLineInput} from '../catalog/products.js';
import type {Checkout} from '../checkout/checkout.js';
import {computeProofHash} from '../checkout/delivery.js';
import type {CallerIdentity} from '../checkout/identities.js';
import {RecordStatus} from '../definitions.js';
import type {BuyerInfo} from '../lib/buyer-fields.js';
import type {McpToolResult} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {BuyerField} from '../lib/proto.js';
import {argsHash} from './base.js';
import type {EmitChargeResult} from './charges.js';
import type {CallerClient} from './clients.js';

/** A recorded charge: the charge receipt and the admission state of the window. */
export type ChargeRecorded = Extract<EmitChargeResult, {status: typeof RecordStatus.Recorded}>;

/** A charge that the window did not admit: a reauthorization, a handoff or a refusal, each with its MCP result. */
export type ChargeNotAdmitted = Exclude<EmitChargeResult, {status: typeof RecordStatus.Recorded}>;

/**
 * The signal that `charge` of a wrapped handler throws when the window does not admit the charge: the budget or the
 * expiry of the payment mandate ran out (`reauthorization_required`), or Lane refused it (`refused`). `status` names
 * which, `result` is the MCP result to answer, and `charge` is the whole answer of `emitCharge`. The wrapper catches
 * exactly this type and answers `result`. A handler may catch it to clean up or to answer a partial result, and may
 * throw it again.
 */
export class PaymentNotAdmitted extends Error {
  readonly status: ChargeNotAdmitted['status'];
  readonly result: McpToolResult;
  readonly charge: ChargeNotAdmitted;

  constructor(charge: ChargeNotAdmitted) {
    super(`the charge was not admitted: ${charge.status}`);
    this.name = 'PaymentNotAdmitted';
    this.status = charge.status;
    this.result = charge.response;
    this.charge = charge;
  }
}

/** A value of a definition, or a function of the tool arguments that answers it. */
type OfArgs<Args, T> = T | ((args: Args) => T);

/**
 * The definition of a paid tool: what `registerTools` reads (`name`, `description`, `inputSchema`, `annotations`),
 * what the tool sells (one `price` with a `product`, or `products`, each a value or a function of the arguments), the
 * buyer fields it needs, and the scope of its cart. Without `cart`, one call is one purchase: the cart id is the tool
 * name and the hash of the arguments, and the checkout binds the tool and the arguments. With `cart`, many calls bill
 * the cart id that it answers, and the checkout binds only the cart and its budget.
 */
export type PaidToolDefinition<Args, Ctx> = {
  name: string;
  description?: string;
  /** The JSON Schema of the arguments, as the server lists it in `tools/list`. */
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  price?: OfArgs<Args, CartLinePrice>;
  product?: OfArgs<Args, string | Product | ProductInput>;
  products?: OfArgs<Args, readonly ProductLineInput[]>;
  requiredBuyerFields?: readonly BuyerField[];
  /** The id of the session cart that this call bills; absent for one purchase per call. */
  cart?: (args: Args, extra: Ctx) => string;
};

/**
 * The options of `charge`: the line (the first line of the cart when absent), the idempotency key and the reason.
 * `idempotencyKey` names the unit of work that the charge bills. A tool on a session cart must give it, because the
 * agent repeats a call that a reauthorization unwound and only the key keeps the units billed before it from billing
 * again; without it `charge` throws `TypeError`. A per-call tool may omit it: the wrapper numbers its charges.
 */
export type PaidToolChargeOptions = {productId?: string; idempotencyKey?: string; reason?: string};

/** What a wrapped handler receives beside the arguments: the caller and the authorized checkout. */
export type PaidToolCall = {
  readonly caller: CallerIdentity;
  readonly checkout: Checkout;
  /** The disclosed buyer fields on the call that authorized the checkout, else `null`. */
  readonly buyer: BuyerInfo | null;
  /**
   * Bills `amountCents` on the checkout and answers the recorded charge. When the window does not admit it, it throws
   * `PaymentNotAdmitted`. Charge before each unit of work, not after it. A tool that sells fixed prices per call takes
   * no charge: the wrapper bills its lines after the handler, and `charge` throws `TypeError`. The default key of a
   * per-call charge is the checkout id and the number of the charge in the run, so a retry of the call after a
   * reauthorization records each charge once; on a session cart each charge gets a new key unless it passes one.
   */
  charge(amountCents: number, options?: PaidToolChargeOptions): Promise<ChargeRecorded>;
};

/** The handler of a paid tool: it runs only on an authorized checkout and holds no payment code. */
export type PaidToolHandler<Args> = (args: Args, paid: PaidToolCall) => Promise<McpToolResult>;

const valueOf = <Args, T>(v: OfArgs<Args, T> | undefined, args: Args): T | undefined =>
  typeof v === 'function' ? (v as (a: Args) => T)(args) : v;

function linesOf<Args, Ctx>(definition: PaidToolDefinition<Args, Ctx>, args: Args): readonly ProductLineInput[] {
  const products = valueOf(definition.products, args);
  if (products) return products;
  const price = valueOf(definition.price, args);
  const product = valueOf(definition.product, args);
  if (!price || product === undefined) throw new TypeError(`paid tool "${definition.name}" needs products, or a price with a product`);
  return [{product, price}];
}

/**
 * Answers the handler that a paid tool passes to its MCP server library. It checks the approval before the handler runs,
 * with `openCheckout` and the lines of the definition: without an approval it answers the handoff, and for a refusal
 * (also of a request with no authenticated caller) the refusal, and the handler does not run. On an authorized
 * checkout it runs the handler. A per-call tool whose lines are all fixed prices bills each line after the handler and
 * closes the checkout with the handler's output as its receipt; any other per-call tool closes after the charges of
 * the handler. A handler that throws `PaymentNotAdmitted` answers its result and leaves the checkout open for the retry;
 * any other throw, and an error result, cancel a per-call checkout, which releases the hold and bills nothing that is
 * not yet captured, and the throw propagates; when the cancel throws too, both errors propagate as an `AggregateError`.
 * The wrapper never closes a session cart.
 */
export function paidTool<Args, Ctx>(
  callerOf: (extra: Ctx) => CallerClient,
  definition: PaidToolDefinition<Args, Ctx>,
  handler: PaidToolHandler<Args>,
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  return async (args, extra) => {
    const client = callerOf(extra);
    const perCall = !definition.cart;
    const products = linesOf(definition, args);
    const opened = await client.openCheckout({
      cartId: definition.cart ? definition.cart(args, extra) : `${definition.name}:${argsHash(args)}`,
      products,
      ...(definition.requiredBuyerFields?.length ? {requiredBuyerFields: definition.requiredBuyerFields} : {}),
      ...(perCall ? {tool: definition.name, args, reopenClosedCart: true} : {}),
    });
    if (!opened.paid) return opened.response;
    const {checkoutId} = opened.checkout;
    const lines = opened.checkout.cart.products;
    const fixed = perCall && lines.some((l) => l.price.type === 'fixed') && lines.every((l) => l.price.type === 'fixed' || l.price.type === 'discount');
    let n = 0;
    const charge = async (amountCents: number, options: PaidToolChargeOptions = {}): Promise<ChargeRecorded> => {
      if (fixed) throw new TypeError(`paid tool "${definition.name}" sells fixed prices per call; the wrapper bills them after the handler`);
      n++;
      const named = options.idempotencyKey?.trim();
      if (!perCall && !named) {
        throw new TypeError(`paid tool "${definition.name}" bills a session cart: charge needs options.idempotencyKey, which names the unit of work`);
      }
      const key = named || `${checkoutId}:${n}`;
      const res = await client.emitCharge({
        checkoutId,
        productId: options.productId ?? lines.find((l) => l.price.type !== 'discount')?.product_id ?? lines[0]!.product_id,
        amountCents,
        idempotencyKey: key,
        ...(options.reason ? {reason: options.reason} : {}),
      });
      if (res.status !== RecordStatus.Recorded) throw new PaymentNotAdmitted(res);
      return res;
    };
    const cancel = (failure?: unknown) =>
      client.cancelCheckout({checkoutId}).catch((cause: unknown) => {
        throw failure === undefined ? cause : new AggregateError([failure, cause], `the handler of "${definition.name}" failed, and the cancel of its checkout failed`);
      });
    let output: McpToolResult;
    try {
      output = await handler(args, {caller: opened.caller, checkout: opened.checkout, buyer: opened.buyer, charge});
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      if (perCall) await cancel(err);
      throw err;
    }
    if (!perCall) return output;
    if (output.isError) {
      await cancel();
      return output;
    }
    for (const line of fixed ? lines.filter((l) => l.price.type === 'fixed') : []) {
      const billed = await client.emitCharge({checkoutId, productId: line.product_id, idempotencyKey: `${checkoutId}:${line.product_id}`});
      if (billed.status !== RecordStatus.Recorded) return billed.response;
    }
    const closed = await client.closeCheckout({
      checkoutId,
      orderId: `ord_${checkoutId}`,
      proofHash: computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue}),
      content: output.content,
      ...(output.structuredContent ? {structuredContent: output.structuredContent} : {}),
    });
    return closed.ok ? closed.result : closed.response;
  };
}
