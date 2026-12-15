/**
 * @file The raw checks of the processor suite: the processor-tier services (`mcp_payments.processor.v1`
 * `CheckoutService`, `BillingService`, `DisputeService`) that no merchant primitive reaches, because the merchant
 * tier of a processor calls them. They build and sign the carts that the merchant tier would build.
 */

import {create, type DescService, type MessageInitShape} from '@bufbuild/protobuf';
import {CURRENCY} from '../definitions.js';
import {generateLaneKeyPair, normalizeKeyPairs, type LaneKeyPair} from '../lib/crypto.js';
import {DiscountPrice, FixedPrice, VariablePrice, type LineItem} from '../line-items/prices.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {LanePaymentsError} from '../transport/connect.js';
import {CheckoutSessionStatus, PaymentMethodRail, SERVICES} from '../transport/services.js';
import {CheckFailed, caseOf, expectThat, type ConformanceContext, type Outcome, type Plainly} from './harness.js';

const ARGS_HASH = '0'.repeat(64);
const CALLER = {sub: 'conformance-buyer', clientResource: 'https://conformance.example/agent'};
const MERCHANT_ACTOR = {type: {case: 'merchant' as const, value: {}}};
const CALLER_ACTOR = {type: {case: 'caller' as const, value: CALLER}};
const USAGE: LineItem = {
  id: 'conformance-usage',
  version: 1,
  title: 'Conformance usage',
  quantity: 1,
  price: new VariablePrice({billing_terms: 'per unit', expected_cents: 500, open: {max_cents_per_charge: 500}}),
};

/** The terms of one cart that a raw check signs; every amount is in integer cents. */
type CartInput = {
  checkoutId: string;
  maximumTotalCents?: number;
  expectedTotalCents?: number;
  cartHashOverride?: string;
  lineItems?: readonly LineItem[];
};

async function merchantKeyOf(ctx: ConformanceContext): Promise<LaneKeyPair> {
  return ctx.options.signingKeys !== undefined ? normalizeKeyPairs(ctx.options.signingKeys, 'signingKeys')[0]! : generateLaneKeyPair();
}

async function signedCart(ctx: ConformanceContext, key: LaneKeyPair, input: CartInput): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const lineItems = input.lineItems ?? [USAGE];
  const maximumTotalCents = input.maximumTotalCents ?? 500;
  const expectedTotalCents = input.expectedTotalCents ?? maximumTotalCents;
  const toolCall = {tool_name: 'conformance_tool', args_hash: ARGS_HASH};
  const cartHash =
    input.cartHashOverride ??
    computeCartHash({
      resource: ctx.resource.href,
      checkoutId: input.checkoutId,
      sessionOwner: CALLER.sub,
      toolCall,
      lineItems,
      maximumTotalCents,
      expectedTotalCents,
      acceptedProcessors: [ctx.processorIssuer],
    });
  const cart = new CartMandate({
    iss: ctx.resource.href,
    sub: CALLER.sub,
    jti: `cm_${input.checkoutId}_${maximumTotalCents}`,
    iat: now,
    exp: now + 900,
    checkout_id: input.checkoutId,
    cart_hash: cartHash,
    tool_call: toolCall,
    line_items: lineItems,
    maximum_total_cents: maximumTotalCents,
    expected_total_cents: expectedTotalCents,
    currency: CURRENCY,
    accepted_processors: [ctx.processorIssuer],
  });
  return signJws(key, cart);
}

const processorCheckout = (ctx: ConformanceContext) => ctx.rpc.processorCheckout;

async function createCheckout(ctx: ConformanceContext, checkoutId: string, cartMandateJws: string): Promise<Outcome> {
  return processorCheckout(ctx).createCheckout({checkoutId, cartMandateJws, paymentMethods: [PaymentMethodRail.WALLET], actor: MERCHANT_ACTOR});
}

/** Runs `rpcs.processor.<name>`: every RPC of the service answers an outcome for a request with only its actor. */
export async function rpcsCheck(ctx: ConformanceContext, key: 'processorCheckout' | 'processorBilling' | 'processorDispute'): Promise<void> {
  const service: DescService = SERVICES[key];
  const client = ctx.raw[key] as Plainly;
  for (const m of service.methods) {
    const fields = new Set(m.input.fields.map((f) => f.localName));
    const init = (fields.has('actor') ? {actor: CALLER_ACTOR} : {}) as MessageInitShape<typeof m.input>;
    const res = await client[m.localName]!(create(m.input, init)).catch((err: unknown) => {
      throw new CheckFailed(`${m.name} answered ${err instanceof LanePaymentsError ? err.code : String(err)}`);
    });
    expectThat(res.outcome.case !== undefined, `${m.name} answered no outcome`);
  }
}

/** Runs `processor.session_round_trip`: create, read, cancel, and an empty read and a refusal for an unknown checkout. */
export async function sessionRoundTrip(ctx: ConformanceContext): Promise<void> {
  const checkoutId = `chk_conf_sess_${ctx.run}`;
  const missing = `chk_conf_missing_${ctx.run}`;
  const created = await createCheckout(ctx, checkoutId, await signedCart(ctx, await merchantKeyOf(ctx), {checkoutId}));
  expectThat(created.outcome.case === 'session', `CreateCheckout answered ${caseOf(created)}, expected session`);
  const session = created.outcome.value as {checkoutId: string; status: CheckoutSessionStatus};
  expectThat(session.checkoutId === checkoutId, 'CreateCheckout named another checkout');
  expectThat(session.status === CheckoutSessionStatus.AWAITING_APPROVAL, 'CreateCheckout answered a session that does not await approval');
  const read = await processorCheckout(ctx).getCheckout({checkoutId});
  expectThat(read.outcome.case === 'read' && read.outcome.value.session?.checkoutId === checkoutId, 'GetCheckout did not read the checkout');
  const cancelled = await processorCheckout(ctx).cancelCheckout({checkoutId, reason: 'conformance', actor: MERCHANT_ACTOR});
  expectThat(cancelled.outcome.case === 'cancelled', `CancelCheckout answered ${caseOf(cancelled)}, expected cancelled`);
  const after = await processorCheckout(ctx).getCheckout({checkoutId});
  expectThat(after.outcome.case === 'read' && after.outcome.value.session?.status === CheckoutSessionStatus.CANCELLED, 'GetCheckout did not read the checkout as cancelled');
  const pricing = await processorCheckout(ctx).updateCheckoutPricing({checkoutId: missing, requestedBudgetCents: 1000n, actor: MERCHANT_ACTOR});
  expectThat(pricing.outcome.case === 'refusal', `UpdateCheckoutPricing of an unknown checkout answered ${caseOf(pricing)}, expected a refusal`);
  const empty = await processorCheckout(ctx).getCheckout({checkoutId: missing});
  expectThat(empty.outcome.case === 'read' && empty.outcome.value.session === undefined, 'GetCheckout of an unknown checkout did not answer an empty read');
}

/** Runs `processor.cart_immutability`: write-once CreateCheckout, the recomputed cart_hash, and the totals of a cart. */
export async function cartImmutability(ctx: ConformanceContext): Promise<void> {
  const key = await merchantKeyOf(ctx);
  const id = (suffix: string) => `chk_conf_${suffix}_${ctx.run}`;
  const expectCase = async (label: string, checkoutId: string, input: Omit<CartInput, 'checkoutId'>, want: string, jws?: string) => {
    const res = await createCheckout(ctx, checkoutId, jws ?? (await signedCart(ctx, key, {checkoutId, ...input})));
    expectThat(caseOf(res) === want, `CreateCheckout of ${label} answered ${caseOf(res)}, expected ${want}`);
    return res;
  };
  const cart = await signedCart(ctx, key, {checkoutId: id('imm')});
  await expectCase('a cart', id('imm'), {}, 'session', cart);
  const repeat = await expectCase('the same cart again', id('imm'), {}, 'session', cart);
  expectThat((repeat.outcome.value as {checkoutId: string}).checkoutId === id('imm'), 'a repeat CreateCheckout named another checkout');
  await expectCase('another cart for a created checkout', id('imm'), {maximumTotalCents: 9900}, 'refusal:quote_frozen');
  await expectCase('a cart with a forged cart_hash', id('forged'), {cartHashOverride: `sha256:${'f'.repeat(64)}`}, 'refusal:quote_changed');
  await expectCase('a cart whose total is below its lines', id('total'), {maximumTotalCents: 100}, 'refusal:invalid_request');
  await expectCase('a cart with no lines and no budget', id('zero_budget'), {lineItems: [], maximumTotalCents: 0, expectedTotalCents: 0}, 'refusal:invalid_request');
  await expectCase(
    'a cart with a discount on no line',
    id('disc'),
    {
      maximumTotalCents: 100,
      lineItems: [
        {id: 'item', version: 1, title: 'Item', quantity: 1, price: new FixedPrice({amount_cents: 200})},
        {id: 'promo', version: 1, title: 'Orphan Promo', quantity: 1, applies_to_id: 'missing-target', price: new DiscountPrice({amount_cents: -100})},
      ],
    },
    'refusal:invalid_request',
  );
}
