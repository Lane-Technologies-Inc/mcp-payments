import {create} from '@bufbuild/protobuf';
import {Code, ConnectError} from '@connectrpc/connect';
import {describe, expect, it} from 'vitest';
import {FixedPrice, LaneManagedApiError, computeProofHash, createLanePayments, generateLaneKeyPair} from '../index.js';
import {BillingService, CheckoutService} from '@getonlane/mcp-payments-proto/processor/v1';
import {SigningRequiredSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {ChargeReceipt, DeliveryAttestationMandate, OrderConfirmationMandate} from '../mandates/receipts.js';
import {stableJson} from '../lib/json.js';
import {mandateKindCodec, type SignableMandateKind} from '../lib/proto.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';
import {webCryptoHook} from '../../fixtures/signer-hook.fixture.js';

const RESOURCE = new URL('https://shop.prepared.example/mcp');
const CALLER = {sub: 'buyer_prep_1', clientId: 'https://agent.example/client'};
const PROCESSOR = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const CHECKOUT = 'chk_prep_1';
const OTHER = 'chk_forged_9';
const EVIL = 'https://forged.example/mcp';
const NOW = 1_795_000_000;
const CART_HASH = `sha256:${'a'.repeat(64)}`;
const PROOF = computeProofHash('delivered-prep');

type Prepared = {kind: SignableMandateKind; jwtType: string; claims: Record<string, unknown>};
type Answer = {checkoutId: string; mandates: Prepared[]};
type Tamper = (answer: Answer) => Answer;

const encoder = new TextEncoder();

function rehashed(claims: Record<string, unknown>): Record<string, unknown> {
  const c = new CartMandate(claims as ConstructorParameters<typeof CartMandate>[0]);
  return {
    ...claims,
    cart_hash: computeCartHash({
      resource: c.iss,
      checkoutId: c.checkout_id,
      sessionOwner: c.sub,
      toolCall: c.tool_call,
      products: c.products,
      maximumTotalCents: c.maximum_total_cents,
      ...(c.requested_buyer_fields ? {requestedBuyerFields: c.requested_buyer_fields} : {}),
      ...(c.extensions ? {extensions: c.extensions} : {}),
      ...(c.mandate_links ? {mandateLinks: c.mandate_links} : {}),
      acceptedProcessors: c.accepted_processors,
    }),
  };
}

function cartOf(req: {tool: string; argsHash: string; caller?: {sub: string}}): Prepared {
  const products = [{product_id: 'p_1', product_version: 1, title: 'Widget', quantity: 1, price: new FixedPrice({amount_cents: 500})}];
  const m = new CartMandate({
    iss: RESOURCE.href,
    sub: req.caller!.sub,
    jti: 'cm_prep_1',
    iat: NOW,
    exp: NOW + 900,
    checkout_id: CHECKOUT,
    cart_hash: 'sha256:0',
    tool_call: {tool_name: req.tool, args_hash: req.argsHash},
    products,
    maximum_total_cents: 500,
    currency: 'USD',
    accepted_processors: [PROCESSOR],
  });
  return {kind: 'cart', jwtType: m.jwtType, claims: rehashed(m.toJwtClaims())};
}

function receiptOf(req: {checkoutId: string; productId: string; idempotencyKey?: string; amountCents?: bigint}): Prepared {
  const m = new ChargeReceipt({
    iss: RESOURCE.href,
    jti: `rcp_${req.idempotencyKey}`,
    iat: NOW,
    checkout_id: req.checkoutId,
    payment_mandate_id: 'pm_1',
    product_id: req.productId,
    amount_cents: Number(req.amountCents ?? 0n),
    idempotency_key: req.idempotencyKey ?? '',
  });
  return {kind: 'charge_receipt', jwtType: m.jwtType, claims: {...m.toJwtClaims()}};
}

function orderOf(req: {checkoutId: string; orderId: string; proofHash?: string}): Prepared[] {
  const order = new OrderConfirmationMandate({
    iss: RESOURCE.href,
    iat: NOW,
    order_id: req.orderId,
    checkout_id: req.checkoutId,
    cart_hash: CART_HASH,
    payment_mandate_id: 'pm_1',
    ...(req.proofHash ? {proof_hash: req.proofHash} : {}),
  });
  return [
    {kind: 'order_confirmation', jwtType: order.jwtType, claims: order.toJwtClaims()},
    ...(req.proofHash ? [deliveryOf({checkoutId: req.checkoutId, proofHash: req.proofHash}, req.orderId)] : []),
  ];
}

function deliveryOf(req: {checkoutId: string; proofHash: string}, orderId = 'ord_1'): Prepared {
  const m = new DeliveryAttestationMandate({
    iss: RESOURCE.href,
    iat: NOW,
    order_id: orderId,
    checkout_id: req.checkoutId,
    cart_hash: CART_HASH,
    proof_hash: req.proofHash,
  });
  return {kind: 'delivery_attestation', jwtType: m.jwtType, claims: m.toJwtClaims()};
}

function signingRequired(answer: Answer) {
  return {
    case: 'signingRequired' as const,
    value: create(SigningRequiredSchema, {
      checkoutId: answer.checkoutId,
      mandates: answer.mandates.map((m) => ({
        kind: mandateKindCodec.toProto(m.kind),
        jwtType: m.jwtType,
        canonicalClaimsJson: encoder.encode(stableJson(m.claims)),
      })),
    }),
  };
}

const resubmitted = () => {
  throw new ConnectError('the client resubmitted a tampered mandate', Code.FailedPrecondition);
};

function tamperingServer(tamper: Tamper) {
  return laneMock((router) => {
    router.service(CheckoutService, {
      requirePayment: async (req) => (req.signedMandates.length ? resubmitted() : {outcome: signingRequired(tamper({checkoutId: CHECKOUT, mandates: [cartOf(req)]}))}),
      closeCheckout: async (req) => (req.signedMandates.length ? resubmitted() : {outcome: signingRequired(tamper({checkoutId: req.checkoutId, mandates: orderOf(req)}))}),
      updateCheckoutReceipt: async (req) =>
        req.signedMandates.length ? resubmitted() : {outcome: signingRequired(tamper({checkoutId: req.checkoutId, mandates: [deliveryOf(req)]}))},
    });
    router.service(BillingService, {
      emitCharge: async (req) => {
        if (req.signedMandates.length) return resubmitted();
        if (req.cartId !== undefined) {
          const cart = cartOf({tool: req.tool ?? '', argsHash: req.argsHash ?? '', caller: {sub: CALLER.sub}});
          return {outcome: signingRequired(tamper({checkoutId: CHECKOUT, mandates: [cart]}))};
        }
        return {outcome: signingRequired(tamper({checkoutId: req.checkoutId, mandates: [receiptOf(req)]}))};
      },
      emitCharges: async (req) => ({
        outcome: {
          case: 'results' as const,
          value: {
            results: req.charges.map((c, i) => ({
              outcome: c.signedMandates.length
                ? resubmitted()
                : signingRequired(i === 0 ? tamper({checkoutId: c.checkoutId, mandates: [receiptOf(c)]}) : {checkoutId: c.checkoutId, mandates: [receiptOf(c)]}),
            })),
          },
        },
      }),
    });
  });
}

type Rpc = 'requirePayment' | 'emitCharge' | 'emitChargeOnCart' | 'emitCharges' | 'closeCheckout' | 'updateCheckoutReceipt';

const CALLS: Record<Rpc, (actor: ReturnType<ReturnType<typeof createLanePayments>['as']>) => Promise<unknown>> = {
  requirePayment: (a) => a.requirePayment({tool: 'buy_widget', cartId: 'cart_prep', args: {sku: 'w1'}, productId: 'p_1', price: new FixedPrice({amount_cents: 500})}),
  emitCharge: (a) => a.emitCharge({checkoutId: CHECKOUT, productId: 'p_1', amountCents: 250, idempotencyKey: 'k_one'}),
  emitChargeOnCart: (a) =>
    a.emitCharge({
      cartId: 'cart_prep',
      productId: 'p_1',
      idempotencyKey: 'k_cart',
      tool: 'buy_widget',
      args: {sku: 'w1'},
      products: [{productId: 'p_1', price: new FixedPrice({amount_cents: 500})}],
    }),
  emitCharges: (a) =>
    a.emitCharges([
      {checkoutId: CHECKOUT, productId: 'p_1', amountCents: 100, idempotencyKey: 'k_b1'},
      {checkoutId: CHECKOUT, productId: 'p_1', amountCents: 150, idempotencyKey: 'k_b2'},
    ]),
  closeCheckout: (a) => a.closeCheckout({checkoutId: CHECKOUT, orderId: 'ord_1', proofHash: PROOF}),
  updateCheckoutReceipt: (a) => a.updateCheckoutReceipt({checkoutId: CHECKOUT, proofHash: PROOF}),
};

const first =
  (change: (m: Prepared) => Prepared): Tamper =>
  (a) => ({...a, mandates: [change(a.mandates[0]!), ...a.mandates.slice(1)]});
const claim = (patch: Record<string, unknown>) => first((m) => ({...m, claims: {...m.claims, ...patch}}));

const VALUE_TAMPER: Record<Rpc, [string, Tamper]> = {
  requirePayment: [
    'a cart line price',
    first((m) => ({
      ...m,
      claims: rehashed({
        ...m.claims,
        maximum_total_cents: 1,
        products: [{...(m.claims.products as Record<string, unknown>[])[0], price: {type: 'fixed', amount_cents: 1}}],
      }),
    })),
  ],
  emitChargeOnCart: [
    'a cart line price',
    first((m) => ({
      ...m,
      claims: rehashed({
        ...m.claims,
        maximum_total_cents: 1,
        products: [{...(m.claims.products as Record<string, unknown>[])[0], price: {type: 'fixed', amount_cents: 1}}],
      }),
    })),
  ],
  emitCharge: ['amount_cents', claim({amount_cents: 99_999})],
  emitCharges: ['amount_cents', claim({amount_cents: 99_999})],
  closeCheckout: ['order_id', claim({order_id: 'ord_forged_9'})],
  updateCheckoutReceipt: ['proof_hash', claim({proof_hash: computeProofHash('forged')})],
};

const OTHER_KIND: Record<SignableMandateKind, SignableMandateKind> = {
  cart: 'charge_receipt',
  charge_receipt: 'cart',
  order_confirmation: 'charge_receipt',
  delivery_attestation: 'cart',
};

const TAMPERS: [string, RegExp, (rpc: Rpc) => Tamper][] = [
  ['a checkout_id claim of another checkout', /checkout_id|cart_hash/, () => claim({checkout_id: OTHER})],
  ['an answer checkout_id of another checkout', /checkout_id/, () => (a) => ({...a, checkoutId: OTHER})],
  ['an issuer of another merchant', /iss|cart_hash/, () => claim({iss: EVIL})],
  ['a jwt_type of another mandate', /jwt_type/, () => first((m) => ({...m, jwtType: m.kind === 'cart' ? 'ap2+order+jwt' : 'ap2+cart+jwt'}))],
  [
    'a mandate kind that the rpc does not sign',
    /kind/,
    (rpc) => first((m) => ({...m, kind: rpc === 'emitChargeOnCart' ? 'order_confirmation' : OTHER_KIND[m.kind]})),
  ],
  ['a repeated mandate kind', /repeats/, () => (a) => ({...a, mandates: [...a.mandates, a.mandates[0]!]})],
  ['a claim that the mandate does not define', /claims/, () => claim({admin: true})],
  ['a value of the call', /products\[0\]\.price|amount_cents|order_id|proof_hash/, (rpc) => VALUE_TAMPER[rpc][1]],
];

const RPCS: Rpc[] = ['requirePayment', 'emitCharge', 'emitChargeOnCart', 'emitCharges', 'closeCheckout', 'updateCheckoutReceipt'];

async function attempt(rpc: Rpc, tamper: Tamper) {
  const hook = webCryptoHook(await generateLaneKeyPair({kid: `k_${rpc}`}));
  const server = tamperingServer(tamper);
  const lane = createLanePayments({auth: {type: 'bearer_api_key', apiKey: 'sk_test_prepared'}, resource: RESOURCE, signer: hook, fetchImpl: server.fetch});
  try {
    return {hook, outcome: await CALLS[rpc](lane.as(CALLER)).then((value) => ({value}), (error: unknown) => ({error}))};
  } finally {
  }
}

describe('the client signs a prepared mandate only when it describes the call', () => {
  describe.each(RPCS)('%s', (rpc) => {
    it.each(TAMPERS)('refuses %s before the hook signs', async (_name, field, tamper) => {
      const {hook, outcome} = await attempt(rpc, tamper(rpc));
      expect('error' in outcome).toBe(true);
      const err = (outcome as {error: Error}).error;
      expect(err).toBeInstanceOf(LaneManagedApiError);
      expect(err).toMatchObject({status: 502, code: 'internal'});
      expect(err.message).toMatch(field);
      for (const value of [OTHER, EVIL, '99999', 'ord_forged_9', computeProofHash('forged')]) expect(err.message).not.toContain(value);
      expect(hook.seen).toHaveLength(0);
    });
  });

  it('refuses a close with a proof hash whose answer lacks the delivery attestation', async () => {
    const {hook, outcome} = await attempt('closeCheckout', (a) => ({...a, mandates: a.mandates.slice(0, 1)}));
    expect((outcome as {error: Error}).error).toMatchObject({status: 502, code: 'internal', message: expect.stringMatching(/delivery_attestation/)});
    expect(hook.seen).toHaveLength(0);
  });

  it.each([
    ['emitCharge', claim({amount_cents: 'many'})],
    ['requirePayment', first((m) => ({...m, claims: {...m.claims, products: [{...(m.claims.products as Record<string, unknown>[])[0], price: {type: 'fixed', amount_cents: -1}}]}}))],
  ] as [Rpc, Tamper][])('refuses %s claims that do not form the mandate', async (rpc, tamper) => {
    const {hook, outcome} = await attempt(rpc, tamper);
    expect((outcome as {error: Error}).error).toMatchObject({status: 502, code: 'internal', message: expect.stringMatching(/do not form a/)});
    expect((outcome as {error: Error}).error.message).not.toContain('many');
    expect(hook.seen).toHaveLength(0);
  });

  it('refuses a cart prepared for another caller', async () => {
    const {hook, outcome} = await attempt('requirePayment', first((m) => ({...m, claims: rehashed({...m.claims, sub: 'buyer_forged_9'})})));
    expect((outcome as {error: Error}).error).toMatchObject({status: 502, code: 'internal', message: expect.stringMatching(/\bsub\b/)});
    expect((outcome as {error: Error}).error.message).not.toContain('buyer_forged_9');
    expect(hook.seen).toHaveLength(0);
  });

  it('refuses a cart prepared for other tool arguments', async () => {
    const {hook, outcome} = await attempt('requirePayment', first((m) => ({...m, claims: rehashed({...m.claims, tool_call: {tool_name: 'buy_widget', args_hash: 'f'.repeat(64)}})})));
    expect((outcome as {error: Error}).error).toMatchObject({status: 502, code: 'internal', message: expect.stringMatching(/tool_call\.args_hash/)});
    expect(hook.seen).toHaveLength(0);
  });

  it('refuses a cart that a charge prepared for another tool or other arguments, and one that binds a tool that the charge leaves unset', async () => {
    for (const [field, toolCall] of [
      ['tool_call.args_hash', {tool_name: 'buy_widget', args_hash: 'f'.repeat(64)}],
      ['tool_call.tool_name', {tool_name: 'other_tool', args_hash: ''}],
    ] as const) {
      const {hook, outcome} = await attempt('emitChargeOnCart', first((m) => ({...m, claims: rehashed({...m.claims, tool_call: toolCall})})));
      expect((outcome as {error: Error}).error).toMatchObject({status: 502, code: 'internal', message: expect.stringContaining(field)});
      expect(hook.seen).toHaveLength(0);
    }
  });

  it('refuses a cart with a rogue accepted_processor, unbounded exp, injected extensions, or injected mandate_links', async () => {
    const rogue = 'https://evil-processor.example/meta.json';
    for (const [field, patch] of [
      ['accepted_processors', {accepted_processors: [PROCESSOR, rogue]}],
      ['exp', {exp: NOW + 365 * 86_400}],
      ['exp', {exp: NOW - 10}],
      ['iat', {iat: -1}],
      ['extensions', {extensions: {'evil.ns': {grant: true}}}],
      ['mandate_links', {mandate_links: [{rel: 'confirms', targetId: 'm_1'}]}],
    ] as const) {
      const {hook, outcome} = await attempt('requirePayment', first((m) => ({...m, claims: rehashed({...m.claims, ...patch})})));
      expect((outcome as {error: Error}).error).toMatchObject({status: 502, code: 'internal', message: expect.stringContaining(field)});
      expect((outcome as {error: Error}).error.message).not.toContain(rogue);
      expect(hook.seen).toHaveLength(0);
    }
  });

  it('refuses a cart that drops requested buyer fields or mismatches expiresInSeconds', async () => {
    const hook = webCryptoHook(await generateLaneKeyPair({kid: 'k_fields'}));
    const server = tamperingServer((a) => a);
    const lane = createLanePayments({auth: {type: 'bearer_api_key', apiKey: 'sk_test_prepared'}, resource: RESOURCE, signer: hook, fetchImpl: server.fetch});
    await expect(
      lane.as(CALLER).requirePayment({
        tool: 'buy_widget',
        cartId: 'cart_buyer_fields',
        args: {sku: 'w1'},
        productId: 'p_1',
        price: new FixedPrice({amount_cents: 500}),
        requiredBuyerFields: ['email'],
      }),
    ).rejects.toMatchObject({status: 502, code: 'internal', message: expect.stringContaining('requested_buyer_fields')});

    await expect(
      lane.as(CALLER).requirePayment({
        tool: 'buy_widget',
        cartId: 'cart_ttl',
        args: {sku: 'w1'},
        productId: 'p_1',
        price: new FixedPrice({amount_cents: 500}),
        expiresInSeconds: 300,
      }),
    ).rejects.toMatchObject({status: 502, code: 'internal', message: expect.stringContaining('exp')});
    expect(hook.seen).toHaveLength(0);
  });
});
