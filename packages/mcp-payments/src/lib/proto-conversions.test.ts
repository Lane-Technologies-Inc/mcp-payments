import {createHash} from 'node:crypto';
import {create, fromBinary, toBinary, type DescMessage, type MessageInitShape, type MessageShape} from '@bufbuild/protobuf';
import {ActorSchema, LineItemPriceSchema, LineItemSchema, SavedCardSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BuyerInfoSchema,
  CheckoutSchema,
  CheckoutSessionSchema,
  CheckoutState as ProtoCheckoutState,
  DisputeEvidenceReceiptSchema,
  LineItemDefinitionSchema,
  LineItemInputSchema,
  LineItemRecordSchema,
  MandateGraphSchema,
  PaymentAuthorizedSchema,
  PaymentMethodOptionSchema,
  PaymentRequiredSchema,
  ProofEvidenceSchema,
  SubmitDisputeEvidenceRequestSchema,
  UpdateLineItemRequestSchema,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {BasePrice, FixedPrice, LINE_ITEM, RecurringPrice, VariablePrice, type LineItem} from '../line-items/prices.js';
import {defineLineItem, definitionFields, definitionOf, lineItemFields, lineItemOf, lineOf, patchFields, patchOf} from '../line-items/line-items.js';
import {Checkout, type CheckoutData as CheckoutRecord, type CheckoutSession} from '../checkout/checkout.js';
import {
  PROOF_EVIDENCE,
  computeProofHash,
  disputeContestToProto,
  disputeFileFromProto,
  disputeReceiptFromProto,
  disputeReceiptToProto,
  type ProofEvidence,
} from '../checkout/delivery.js';
import {
  authorizedFields,
  authorizedOf,
  buyerFields,
  buyerOf,
  requiredFields,
  requiredOf,
  sessionFields,
  sessionOf,
  type PaymentRequiredPayload,
} from '../checkout/handoff.js';
import {ACTOR} from '../checkout/identities.js';
import {savedCardFromProto, savedCardToProto, type SavedCard} from '../checkout/payment-methods.js';
import {HandoffStatus} from '../definitions.js';
import {generateLaneKeyPair} from './crypto.js';
import {
  AttributionStatus,
  CheckoutSessionStatus,
  CheckoutState,
  DisputeEvidenceStatus,
  SubscriptionStatus,
  WireError,
} from './proto.js';
import {signJws} from '../mandates/mandate.js';
import {ChargeReceipt, flatMetadata, graphFields, graphOf} from '../mandates/receipts.js';

const wire = <D extends DescMessage>(schema: D, init: MessageInitShape<D>): MessageShape<D> => fromBinary(schema, toBinary(schema, create(schema, init)));

describe('proof evidence', () => {
  const hashOf = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

  it.each<[string, ProofEvidence]>([
    ['bytes', new Uint8Array([0, 255, 10, 13])],
    ['text', 'UPS 1Z999AA10123456784'],
    ['a JSON object', {b: 1, a: [true, null, 'x', {d: 2, c: 'é'}]}],
    ['a JSON array', [{z: 1, y: 2}, 3]],
  ])('round trips %s byte-exact: the proto bytes hash to the proof hash of the local evidence', (_name, evidence) => {
    const p = wire(ProofEvidenceSchema, PROOF_EVIDENCE.toProto(evidence));
    const bytes = p.content.case === 'data' ? p.content.value : new TextEncoder().encode(p.content.value);
    expect(hashOf(bytes)).toBe(computeProofHash(evidence));
    const back = PROOF_EVIDENCE.fromProto(p, 'evidence');
    expect(back).toEqual(evidence);
    expect(computeProofHash(back)).toBe(computeProofHash(evidence));
  });

  it('refuses canonical_json that is not sorted-key JSON text, a JSON primitive, text that is not JSON, and no content', () => {
    for (const text of ['{"b":1,"a":2}', '{ "a": 1 }', '"text"', '7', 'not json']) {
      expect(() => PROOF_EVIDENCE.fromProto(wire(ProofEvidenceSchema, {content: {case: 'canonicalJson', value: text}}), 'evidence')).toThrow(WireError);
    }
    expect(() => PROOF_EVIDENCE.fromProto(wire(ProofEvidenceSchema, {}), 'evidence')).toThrow(/exactly one/);
    expect(() => PROOF_EVIDENCE.fromProto(undefined, 'evidence')).toThrow(WireError);
  });
});

describe('prices and line items', () => {
  it.each([
    ['fixed', new FixedPrice({amount_cents: 1500})],
    ['variable without a quote', new VariablePrice({billing_terms: '$0.20 per GPU minute'})],
    ['variable with a quote', new VariablePrice({billing_terms: '$0.20 per GPU minute', quote_cents: 400})],
    ['recurring', new RecurringPrice({amount_cents: 900, frequency: 'MONTHLY', quote_cents: 2700})],
    ['recurring without a quote', new RecurringPrice({amount_cents: 100, frequency: 'ANNUALLY'})],
  ])('round trips a %s price to its own price class', (_name, price) => {
    const back = BasePrice.fromProto(wire(LineItemPriceSchema, price.toProto()), 'price');
    expect(back).toBeInstanceOf(price.constructor);
    expect(back).toEqual(price);
    expect([back.quotedCents, back.dueNowCents]).toEqual([price.quotedCents, price.dueNowCents]);
  });

  it('refuses a price with no member, unsafe cents and a price that its class refuses', () => {
    expect(() => BasePrice.fromProto(wire(LineItemPriceSchema, {}), 'price')).toThrow(WireError);
    expect(() => BasePrice.fromProto(undefined, 'price')).toThrow(/price/);
    expect(() => BasePrice.fromProto(wire(LineItemPriceSchema, {type: {case: 'fixed', value: {amountCents: 2n ** 60n}}}), 'price')).toThrow(WireError);
    expect(() => BasePrice.fromProto(wire(LineItemPriceSchema, {type: {case: 'fixed', value: {amountCents: -1n}}}), 'price')).toThrow(RangeError);
    expect(() => BasePrice.fromProto(wire(LineItemPriceSchema, {type: {case: 'recurring', value: {amountCents: 5n}}}), 'price')).toThrow(/frequency/);
  });

  it('round trips a line item with extensions and a description', () => {
    const line: LineItem = {
      id: 'report',
      version: 2,
      title: 'Market report',
      description: 'EU edition',
      extensions: {'com.acme/v1': {region: 'eu', pages: 40, tags: ['a', 'b']}},
      quantity: 3,
      price: new FixedPrice({amount_cents: 4500}),
    };
    expect(LINE_ITEM.fromProto(wire(LineItemSchema, LINE_ITEM.toProto(line)), 'line_items')).toEqual(line);
    const bare = {...line, description: undefined, extensions: undefined};
    expect(LINE_ITEM.fromProto(wire(LineItemSchema, LINE_ITEM.toProto(bare)), 'line_items')).toEqual({...line, description: undefined, extensions: undefined});
  });

  it('reads a line input with a catalog id or an inline item, and refuses one with neither', () => {
    const price = {type: {case: 'fixed' as const, value: {amountCents: 10n}}};
    const read = (init: MessageInitShape<typeof LineItemInputSchema>, field: string) => lineOf(wire(LineItemInputSchema, init), field);
    expect(read({itemRef: {case: 'lineItemId', value: 'report'}, quantity: 2, price}, 'line_items[0]')).toEqual({lineItemId: 'report', quantity: 2, price: new FixedPrice({amount_cents: 10})});
    expect(read({itemRef: {case: 'item', value: {id: 'adhoc', title: 'Ad hoc'}}, price}, 'line').item).toEqual({id: 'adhoc', title: 'Ad hoc'});
    expect(() => read({price}, 'line')).toThrow(/exactly one of line_item_id and item/);
    expect(() => read({itemRef: {case: 'lineItemId', value: 'report'}}, 'line')).toThrow(/line needs exactly one of price and price_id/);
  });
});

describe('line items', () => {
  const lineItem = defineLineItem({
    id: 'report',
    title: 'Market report',
    description: 'EU',
    extensions: {'com.acme/v1': {pages: 40}},
    fulfillment: {requiredBuyerFields: ['email', 'shipping_address']},
    metadata: {sku: 'R-1'},
    version: 3,
  });

  it('round trips a line item record, with the hash and the metadata entries', () => {
    const record = wire(LineItemRecordSchema, lineItemFields(lineItem));
    expect(record.lineItemHash).toMatch(/^sha256:/);
    expect(record.metadata?.entries).toEqual({sku: 'R-1'});
    expect(lineItemOf(record)).toEqual(lineItem);
  });

  it('reads an empty buyer field list as no list, so the line item hashes the same on both sides', () => {
    const bare = defineLineItem({id: 'p', title: 'P'});
    expect(lineItemOf(wire(LineItemRecordSchema, lineItemFields(bare)))).toEqual(bare);
  });

  it('round trips an inline line item definition without metadata', () => {
    const {metadata: _metadata, ...rest} = lineItem;
    expect(definitionOf(wire(LineItemDefinitionSchema, definitionFields(lineItem)))).toEqual(rest);
  });

  it('round trips a patch with only the fields that it sets', () => {
    const patch = {title: 'New', fulfillment: {requiredBuyerFields: ['phone' as const]}, metadata: {sku: 'X'}};
    const msg = wire(UpdateLineItemRequestSchema, {...patchFields(patch), lineItemId: 'report'});
    expect([msg.lineItemId, patchOf(msg)]).toEqual(['report', patch]);
    const empty = wire(UpdateLineItemRequestSchema, {...patchFields({}), lineItemId: 'report'});
    expect(patchOf(empty)).toEqual({});
  });
});

const INSTANT = '2026-10-14T18:00:00.000Z';
const LATER = '2026-10-14T18:05:30.250Z';

describe('a checkout', () => {
  const full: CheckoutRecord = {
    checkoutId: 'chk_1',
    version: 4,
    state: CheckoutState.Closed,
    updatedAt: LATER,
    cartMandateJws: 'eyJ.cart.sig',
    approval: {url: 'https://pay.example/approve/chk_1'},
    customerId: 'cus_9',
    buyerId: `sha256:${'a'.repeat(64)}`,
    clientResource: 'https://agent.example/mcp',
    sessionId: 'sess_7',
    authorization: {paymentMandateId: 'pm_1', paymentId: 'pay_1', processorClientId: 'https://pay.example/meta.json', at: INSTANT},
    order: {orderId: 'ord_1', confirmationJws: 'eyJ.order.sig'},
    delivery: {attestationJws: 'eyJ.delivery.sig'},
  };

  it('round trips every field to a Checkout', () => {
    const back = Checkout.fromProto(wire(CheckoutSchema, new Checkout(full).toProto()));
    expect(back).toBeInstanceOf(Checkout);
    expect({...back}).toEqual(full);
  });

  it('round trips a checkout that awaits approval, with an approval and no url', () => {
    const awaiting: CheckoutRecord = {checkoutId: 'chk_2', version: 1, state: CheckoutState.AwaitingApproval, updatedAt: INSTANT, cartMandateJws: 'x', approval: {}, sessionId: 'c'};
    expect({...Checkout.fromProto(wire(CheckoutSchema, new Checkout(awaiting).toProto()))}).toEqual(awaiting);
  });

  it('refuses a checkout with no state or no updated_at', () => {
    const msg = wire(CheckoutSchema, new Checkout(full).toProto());
    expect(() => Checkout.fromProto({...msg, state: ProtoCheckoutState.UNSPECIFIED})).toThrow(/checkout.state/);
    expect(() => Checkout.fromProto({...msg, updatedAt: undefined})).toThrow(/checkout.updated_at/);
  });
});

const CARD: SavedCard = {cardId: 'card_91', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, label: 'Work', isDefault: true, autoChargeAllowed: false};

describe('sessions, handoffs and the authorized answer', () => {
  const session: CheckoutSession = {
    checkout_id: 'chk_1',
    status: CheckoutSessionStatus.Authorized,
    amount_cents: 2400,
    currency: 'USD',
    charge_count: 2,
    approval_url: 'https://pay.example/a',
    buyer_id: 'sha256:b',
    payment_method: {card_id: 'card_91', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030, is_default: true},
    payment_mandate_jws: 'eyJ.pm',
    payment_receipt_jws: 'eyJ.receipt',
    subscriptions: [{line_item_id: 'pro-plan', status: SubscriptionStatus.Active, paid_through: LATER}, {line_item_id: 'x', status: SubscriptionStatus.Paused}],
  };

  it('round trips a card on file', () => {
    expect(savedCardFromProto(wire(SavedCardSchema, savedCardToProto(CARD)))).toEqual(CARD);
  });

  it('round trips a processor session with its subscriptions', () => {
    expect(sessionOf(wire(CheckoutSessionSchema, sessionFields(session)))).toEqual(session);
    const bare: CheckoutSession = {checkout_id: 'chk_2', status: CheckoutSessionStatus.AwaitingApproval, amount_cents: 0, currency: 'USD', charge_count: 0};
    expect(sessionOf(wire(CheckoutSessionSchema, sessionFields(bare)))).toEqual(bare);
  });

  it('refuses a session in another currency', () => {
    expect(() => sessionOf(wire(CheckoutSessionSchema, {...sessionFields(session), currency: 'EUR'}))).toThrow(/USD/);
  });

  const handoff: PaymentRequiredPayload = {
    status: HandoffStatus.PaymentRequired,
    merchant_mcp_url: 'https://research.acme.example/mcp',
    tool: 'buy_report',
    checkout_id: 'chk_1',
    line_items: [{id: 'report', version: 1, title: 'Report', quantity: 1, price: new FixedPrice({amount_cents: 1500})}],
    maximum_total_cents: 1500,
    predicted_budget_cents: 1500,
    currency: 'USD',
    requested_buyer_fields: ['email'],
    accepted_processors: [{processor_client_id: 'https://pay.example/meta.json', name: 'Pay'}, {processor_client_id: 'https://other.example'}],
    supported_payment_methods: [
      {method: 'wallet', name: 'Wallet', description: 'd', tool: 'lane_wallet.approve_checkout', arguments: {checkout_id: 'chk_1'}},
      {method: 'hosted_card', name: 'Card', description: 'd', approval_url: 'https://pay.example/h', save_card_option: 'optional'},
      {method: 'vaulted_card', name: 'Saved', description: 'd', cards: [{card_id: 'card_91', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030}], approval_url: 'https://pay.example/v'},
    ],
    next_step: 'Ask the buyer to approve.',
  };

  it('round trips the payment_required handoff with every approval option', () => {
    expect(requiredOf(wire(PaymentRequiredSchema, requiredFields(handoff)))).toEqual(handoff);
  });

  it('refuses an approval option with no member, and keeps the tool of any wallet for the client to judge', () => {
    const msg = wire(PaymentRequiredSchema, requiredFields(handoff));
    expect(() => requiredOf({...msg, supportedPaymentMethods: [create(PaymentMethodOptionSchema, {})]})).toThrow(WireError);
    const wallet = create(PaymentMethodOptionSchema, {method: {case: 'wallet', value: {name: 'w', description: 'd', tool: 'other.tool', arguments: {checkoutId: 'chk_1'}}}});
    expect(requiredOf({...msg, supportedPaymentMethods: [wallet]}).supported_payment_methods).toMatchObject([{method: 'wallet', tool: 'other.tool'}]);
  });

  it('round trips the buyer fields', () => {
    const buyer = {
      email: 'b@example.com',
      name: 'Ada',
      shipping_address: {line1: '1 Main St', city: 'Springfield', postalCode: '12345', country: 'US'},
      billing_address: {recipient: 'Ada', line1: '2 Side St', country: 'US'},
      date_of_birth: '1990-01-31',
    };
    expect(buyerOf(wire(BuyerInfoSchema, buyerFields(buyer)))).toEqual(buyer);
  });

  it('round trips the authorized answer, and an absent buyer as null', () => {
    const checkout: CheckoutRecord = {checkoutId: 'chk_1', version: 2, state: CheckoutState.Authorized, updatedAt: INSTANT, cartMandateJws: 'j', sessionId: 'c'};
    const answer = {checkout, session, lineItems: handoff.line_items!, buyer: null, customerId: 'cus_1'};
    const back = authorizedOf(wire(PaymentAuthorizedSchema, authorizedFields(answer)));
    expect({...back, checkout: {...back.checkout}}).toEqual(answer);
  });
});

describe('actors, flat metadata, mandates and disputes', () => {
  it('round trips both actors, and reads an absent actor as null', () => {
    const caller = {sub: 'user_1', clientResource: 'https://agent.example/mcp'};
    expect(ACTOR.fromProto(wire(ActorSchema, ACTOR.toProto(caller)))).toEqual(caller);
    expect(ACTOR.fromProto(wire(ActorSchema, ACTOR.toProto({sub: 'user_2'})))).toEqual({sub: 'user_2'});
    expect(ACTOR.fromProto(wire(ActorSchema, ACTOR.toProto('merchant')))).toBe('merchant');
    expect([ACTOR.fromProto(undefined), ACTOR.fromProto(wire(ActorSchema, {}))]).toEqual([null, null]);
  });

  it('refuses receipt metadata that is not flat or has more than 50 keys', () => {
    expect(flatMetadata({a: 'x', b: 2, c: false}, 'metadata')).toEqual({a: 'x', b: 2, c: false});
    expect(() => flatMetadata({a: {nested: true}}, 'metadata')).toThrow(/metadata\["a"\]/);
    expect(() => flatMetadata({a: null}, 'metadata')).toThrow(WireError);
    expect(() => flatMetadata(Object.fromEntries(Array.from({length: 51}, (_, i) => [`k${i}`, i])), 'metadata')).toThrow(/51 keys/);
  });

  it('round trips a mandate graph with claims, links, created_at and the signed charge receipts in order', async () => {
    const key = await generateLaneKeyPair();
    const receipt = (jti: string, follows?: string) =>
      new ChargeReceipt({iss: 'https://m.example/mcp', jti, iat: 1_790_000_010, checkout_id: 'chk_1', payment_mandate_id: 'pm_1', line_item_id: 'p', amount_cents: 5, idempotency_key: jti, ...(follows ? {follows} : {})});
    const signed = async (r: ChargeReceipt) => new ChargeReceipt(r.toJwtClaims(), await signJws(key, r));
    const graph = {
      chargeReceipts: [await signed(receipt('rcp_a')), await signed(receipt('rcp_b', 'rcp_a'))],
      rootId: 'cm_1',
      mandates: [
        {id: 'cm_1', kind: 'cart', checkoutId: 'chk_1', jws: 'eyJ.c', claims: {iat: 1_790_000_000, cart: {total: 1500}}, links: [], createdAt: 1_790_000_000},
        {id: 'pm_1', kind: 'payment', links: [{rel: 'authorizes', targetId: 'cm_1', targetHash: 'sha256:c'}], createdAt: 1_790_000_005},
      ],
      links: [{sourceId: 'pm_1', rel: 'authorizes', targetId: 'cm_1', targetHash: 'sha256:c'}],
    };
    expect(graphOf(wire(MandateGraphSchema, graphFields(graph)))).toEqual(graph);
  });

  it('round trips a dispute receipt and a contest with its files as bytes', () => {
    const receipt = {
      disputeId: 'dsp_5',
      status: DisputeEvidenceStatus.Submitted,
      attributionStatus: AttributionStatus.Verified,
      submittedProofHash: `sha256:${'c'.repeat(64)}`,
      committedProofHash: `sha256:${'c'.repeat(64)}`,
      receivedAt: INSTANT,
    };
    expect(disputeReceiptFromProto(wire(DisputeEvidenceReceiptSchema, disputeReceiptToProto(receipt)))).toEqual(receipt);
    const contest = {summary: 'Delivered on time.', evidence: {tracking: '1Z999'}, files: [{name: 'pod.pdf', contentType: 'application/pdf' as const, data: new TextEncoder().encode('%PDF-1.7')}]};
    const msg = wire(SubmitDisputeEvidenceRequestSchema, disputeContestToProto('dsp_5', contest, 'key-1'));
    expect([msg.disputeId, msg.idempotencyKey, msg.evidence?.content.case, new TextDecoder().decode(msg.files[0]!.data)]).toEqual(['dsp_5', 'key-1', 'canonicalJson', '%PDF-1.7']);
    expect({
      summary: msg.summary,
      evidence: PROOF_EVIDENCE.fromProto(msg.evidence, 'evidence'),
      files: msg.files.map((f, i) => disputeFileFromProto(f, `files[${i}]`)),
    }).toEqual(contest);
  });
});
