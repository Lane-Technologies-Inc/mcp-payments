import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {LanePaymentsError, createLanePayments} from '../index.js';
import {generateLaneKeyPair, type SignerConfig} from '../signing.js';
import {CloseStatus} from '@getonlane/mcp-payments-proto/merchant/v1';
import {BillingService, CheckoutService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {MandateKind, RefusalCode, SigningRequiredSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {ChargeReceipt} from '../mandates/receipts.js';
import {checkPreparedMandates, signMandates} from '../signer/signing-hook.js';
import type {Signer} from '../signer/signers.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';
import {webCryptoHook} from '../../fixtures/signer-hook.fixture.js';

const RESOURCE = new URL('https://shop.errors.example/mcp');
const CALLER = {sub: 'buyer_err_1', clientResource: 'https://agent.example/client'};
const encoder = new TextEncoder();

const receipt = new ChargeReceipt({
  iss: RESOURCE.href,
  jti: 'rcp_err_1',
  iat: 1_795_000_000,
  checkout_id: 'chk_err_1',
  payment_mandate_id: 'pm_1',
  line_item_id: 'p_1',
  amount_cents: 250,
  idempotency_key: 'k_err_1',
});
const claimsBytes = encoder.encode(JSON.stringify(receipt.toJwtClaims()));

type WireMandate = {kind: MandateKind; jwtType: string; canonicalClaimsJson: Uint8Array};

async function emitAgainst(mandates: readonly WireMandate[], signer: SignerConfig) {
  const server = laneMock((router) => {
    router.service(BillingService, {
      emitCharge: async () => ({
        outcome: {case: 'signingRequired' as const, value: create(SigningRequiredSchema, {checkoutId: 'chk_err_1', mandates: [...mandates]})},
      }),
    });
  });
  const lane = createLanePayments({clientId: 'mcpc_errors', clientSecret: 'mcps_test_errors', resource: RESOURCE, signer, fetchImpl: server.fetch});
  try {
    return await lane.as(CALLER).emitCharge({checkoutId: 'chk_err_1', lineItemId: 'p_1', amountCents: 250, idempotencyKey: 'k_err_1'});
  } finally {
  }
}

describe('a malformed SigningRequired answer reaches the merchant as LanePaymentsError internal', () => {
  const genuine: WireMandate = {kind: MandateKind.CHARGE_RECEIPT, jwtType: receipt.jwtType, canonicalClaimsJson: claimsBytes};

  it.each([
    ['no mandates', [] as WireMandate[], /mandates/],
    ['claims that are not UTF-8', [{...genuine, canonicalClaimsJson: new Uint8Array([0xff, 0xfe])}], /canonical_claims_json/],
    ['claims that are a JSON array', [{...genuine, canonicalClaimsJson: encoder.encode('[1]')}], /canonical_claims_json/],
    ['claims that are a JSON string', [{...genuine, canonicalClaimsJson: encoder.encode('"x"')}], /canonical_claims_json/],
    ['claims that are not JSON', [{...genuine, canonicalClaimsJson: encoder.encode('{')}], /canonical_claims_json/],
    ['a blank jwt_type', [{...genuine, jwtType: '  '}], /jwt_type/],
  ])('refuses %s before the hook signs', async (_name, mandates, field) => {
    const hook = webCryptoHook(await generateLaneKeyPair({kid: 'k_err'}));
    const err = await emitAgainst(mandates, hook).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).toMatchObject({status: 502, code: 'internal'});
    expect((err as Error).message).toMatch(field);
    expect(hook.seen).toHaveLength(0);
  });

  it('keeps a signer that answers an empty JWS a TypeError that names signer.sign', async () => {
    const empty: Signer = {mode: 'self_managed', signingJwksUri: () => undefined, sign: async () => '  '};
    const prepared = await checkPreparedMandates('emit_charge', {checkoutId: 'chk_err_1', mandates: [genuine]}, {charge_receipt: () => undefined});
    const err = await signMandates(prepared, empty).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(/signer\.sign/);
  });
});

describe('missing optional proto3 response messages fail closed with 502 internal', () => {
  it('refuses missing chargeReceipt, subscription, and checkout on close/cancel', async () => {
    const server = laneMock((router) => {
      router.service(BillingService, {
        emitCharge: async (req) =>
          req.lineItemId === 'plan_1'
            ? {outcome: {case: 'refusal' as const, value: {code: RefusalCode.CHARGE_INVALID, message: 'line item "plan_1" is recurring'}}}
            : {outcome: {case: 'recorded' as const, value: {duplicate: false}}},
        emitSubscription: async () => ({outcome: {case: 'recorded' as const, value: {duplicate: false}}}),
      });
      router.service(CheckoutService, {
        closeCheckout: async () => ({outcome: {case: 'closed' as const, value: {checkoutId: 'chk_1', orderId: 'ord_1', status: CloseStatus.CLOSED}}}),
        cancelCheckout: async () => ({outcome: {case: 'cancelled' as const, value: {checkoutId: 'chk_1'}}}),
      });
    });
    const lane = createLanePayments({clientId: 'mcpc_missing', clientSecret: 'mcps_test_missing', resource: RESOURCE, fetchImpl: server.fetch});
    const actor = lane.as(CALLER);

    await expect(actor.emitCharge({checkoutId: 'chk_1', lineItemId: 'p_1', amountCents: 100})).rejects.toMatchObject({
      name: 'LanePaymentsError',
      status: 502,
      code: 'internal',
    });
    await expect(actor.emitCharge({checkoutId: 'chk_1', lineItemId: 'plan_1'})).rejects.toMatchObject({
      name: 'LanePaymentsError',
      status: 502,
      code: 'internal',
    });
    await expect(actor.close({checkoutId: 'chk_1', orderId: 'ord_1'})).rejects.toMatchObject({
      name: 'LanePaymentsError',
      status: 502,
      code: 'internal',
    });
    await expect(actor.cancel({checkoutId: 'chk_1'})).rejects.toMatchObject({
      name: 'LanePaymentsError',
      status: 502,
      code: 'internal',
    });
  });
});
