import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {LanePaymentsError, createLanePayments} from '../index.js';
import {generateLaneKeyPair} from '../signing.js';
import {RecordStatus} from '../definitions.js';
import type {ChargeItem} from '@getonlane/mcp-payments-proto/merchant/v1';
import {BillingService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {MandateKind, SigningRequiredSchema} from '@getonlane/mcp-payments-proto/common/v1';
import {stableJson} from '../lib/json.js';
import {ChargeReceipt} from '../mandates/receipts.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const RESOURCE = new URL('https://shop.rounds.example/mcp');
const CALLER = {sub: 'buyer_rounds_1', clientResource: 'https://agent.example/client'};
const CHECKOUT = 'chk_rounds_1';
const encoder = new TextEncoder();

function prepared(item: ChargeItem) {
  const receipt = new ChargeReceipt({
    iss: RESOURCE.href,
    jti: `rcp_${item.idempotencyKey}`,
    iat: 1_795_000_000,
    checkout_id: item.checkoutId,
    payment_mandate_id: 'pm_1',
    ...(item.lineItemId !== undefined ? {line_item_id: item.lineItemId} : {}),
    amount_cents: Number(item.amountCents),
    idempotency_key: item.idempotencyKey,
  });
  return {
    outcome: {
      case: 'signingRequired' as const,
      value: create(SigningRequiredSchema, {
        checkoutId: item.checkoutId,
        mandates: [{kind: MandateKind.CHARGE_RECEIPT, jwtType: receipt.jwtType, canonicalClaimsJson: encoder.encode(stableJson(receipt.toJwtClaims()))}],
      }),
    },
  };
}

const recorded = (item: ChargeItem) => ({
  outcome: {case: 'recorded' as const, value: {chargeReceipt: ChargeReceipt.fromJws(item.signedMandates[0]!.jws).toProto(), duplicate: false}},
});

type Round = (items: readonly ChargeItem[]) => {outcome: unknown}[];

async function batch(first: Round, second: Round) {
  const server = laneMock((router) => {
    router.service(BillingService, {
      emitCharges: async (req) => ({
        outcome: {case: 'results' as const, value: {results: (req.charges[0]!.signedMandates.length ? second : first)(req.charges) as never}},
      }),
    });
  });
  const lane = createLanePayments({
    clientId: 'mcpc_rounds', clientSecret: 'mcps_test_rounds',
    resource: RESOURCE,
    signingKeys: await generateLaneKeyPair({kid: 'k_rounds'}),
    signingJwksUri: new URL('https://shop.rounds.example/.well-known/lane-sig-jwks.json'),
    fetchImpl: server.fetch,
  });
  try {
    return await lane.as(CALLER).emitCharges([
      {checkoutId: CHECKOUT, lineItemId: 'p_1', amountCents: 100, idempotencyKey: 'k_r1'},
      {checkoutId: CHECKOUT, lineItemId: 'p_1', amountCents: 150, idempotencyKey: 'k_r2'},
    ]);
  } finally {
  }
}

describe('emitCharges with client signing', () => {
  it('records both items over two rounds', async () => {
    const results = await batch((items) => items.map(prepared), (items) => items.map(recorded));
    expect(results.map((r) => r.status)).toEqual([RecordStatus.Recorded, RecordStatus.Recorded]);
  });

  it.each([
    ['the first round', ((items) => items.slice(1).map(prepared)) as Round, ((items) => items.map(recorded)) as Round],
    ['the second round', ((items) => items.map(prepared)) as Round, ((items) => items.slice(1).map(recorded)) as Round],
  ])('answers LanePaymentsError internal when %s answers fewer results than items sent', async (_round, first, second) => {
    const err = await batch(first, second).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).toMatchObject({status: 502, code: 'internal', message: expect.stringMatching(/results/)});
  });

  it('refuses only the item that Lane asks to sign a second time, and keeps the result of the other item', async () => {
    const results = await batch(
      (items) => items.map(prepared),
      (items) => items.map((item) => (item.idempotencyKey === 'k_r2' ? prepared(item) : recorded(item))),
    );
    expect(results[0]).toMatchObject({status: RecordStatus.Recorded, receipt: {idempotency_key: 'k_r1', amount_cents: 100}});
    expect(results[1]).toMatchObject({status: RecordStatus.Refused, errorCode: 'charge_invalid'});
    expect(results[1]!.status === RecordStatus.Refused && results[1]!.response.isError).toBe(true);
  });
});
