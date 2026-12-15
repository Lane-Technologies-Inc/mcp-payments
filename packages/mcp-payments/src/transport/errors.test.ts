import {Code, ConnectError} from '@connectrpc/connect';
import {describe, expect, expectTypeOf, it} from 'vitest';
import {createLanePayments, PaymentNotAdmitted} from '../index.js';
import {HttpLineItems} from '../line-items/line-items.js';
import {REFUSAL_CODES, refusalCodeCodec, type RefusalCodeValue} from '../lib/proto.js';
import {BillingService, LineItemService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {LanePaymentsError, laneApiErrorOf, type LanePaymentsErrorCode} from './connect.js';
import {channelFor} from './connect.js';
import {LANE_PROCESSOR} from './providers.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const ALL: RefusalCodeValue[] = [...REFUSAL_CODES, 'invalid_request', 'not_found'];

const refusing = (code: RefusalCodeValue) => ({outcome: {case: 'refusal' as const, value: {code: refusalCodeCodec.toProto(code), message: 'no'}}});

function over(routes: Parameters<typeof laneMock>[0]) {
  return createLanePayments({
    clientId: 'mcpc_errors',
    clientSecret: 'mcps_test_errors',
    resource: new URL('https://shop.errors.example/mcp'),
    fetchImpl: laneMock(routes).fetch,
  });
}

describe('a refusal in outcome.refusal maps to the client behavior of each code', () => {
  it('covers every proto refusal code', () => {
    const proto = Object.values(RefusalCode).filter((v): v is RefusalCode => typeof v === 'number' && v !== RefusalCode.UNSPECIFIED);
    expect(proto.map((v) => refusalCodeCodec.fromProto(v, 'code')).sort()).toEqual([...ALL].sort());
  });

  it.each(ALL)('%s', async (code) => {
    const lane = over((r) => r.service(BillingService, {emitCharge: async () => refusing(code)}));
    const charge = lane.asMerchant().emitCharge({checkoutId: 'chk_1', lineItemId: 'p'});
    if ((REFUSAL_CODES as readonly string[]).includes(code)) {
      const err = await charge.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PaymentNotAdmitted);
      expect(err).toMatchObject({status: 'refused', outcome: {status: 'refused', errorCode: code, message: 'no'}});
      expect('charge' in (err as object)).toBe(false);
    } else if (code === 'invalid_request') {
      await expect(charge).rejects.toMatchObject({name: 'TypeError', code, message: 'no'});
    } else {
      await expect(charge).rejects.toMatchObject({name: 'Error', code, message: `${code}: no`});
    }
  });

  it.each(ALL)('%s from a line item call is a LanePaymentsError with that code', async (code) => {
    const {fetch} = laneMock((r) => r.service(LineItemService, {updateLineItem: async () => refusing(code)}));
    const err = await new HttpLineItems(
      channelFor(LANE_PROCESSOR, {clientId: 'mcpc_errors', clientSecret: 'mcps_test_errors', fetchImpl: fetch}),
    )
      .update('p', {title: 'x'})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).toMatchObject({code, message: `${code}: no`, body: {code, message: 'no'}});
    expect((err as LanePaymentsError).status).toBeGreaterThanOrEqual(400);
  });
});

describe('a Connect error maps to one LanePaymentsError with a stable code', () => {
  const STATUS: Record<string, [string, number]> = {
    Canceled: ['canceled', 499],
    Unknown: ['unknown', 500],
    InvalidArgument: ['invalid_argument', 400],
    DeadlineExceeded: ['deadline_exceeded', 504],
    NotFound: ['not_found', 404],
    AlreadyExists: ['already_exists', 409],
    PermissionDenied: ['permission_denied', 403],
    ResourceExhausted: ['resource_exhausted', 429],
    FailedPrecondition: ['failed_precondition', 400],
    Aborted: ['aborted', 409],
    OutOfRange: ['out_of_range', 400],
    Unimplemented: ['unimplemented', 501],
    Internal: ['internal', 500],
    Unavailable: ['unavailable', 503],
    DataLoss: ['data_loss', 500],
    Unauthenticated: ['unauthorized', 401],
  };

  it.each(Object.entries(STATUS))('%s', (name, [code, status]) => {
    const cause = new Error('root');
    const err = laneApiErrorOf(new ConnectError('server said no', Code[name as keyof typeof Code], undefined, undefined, cause));
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).not.toBeInstanceOf(ConnectError);
    expect({code: err.code, status: err.status, message: err.message, cause: err.cause}).toEqual({code, status, message: `${code}: server said no`, cause});
  });

  it('maps every Connect code', () => {
    expect(Object.keys(STATUS).sort()).toEqual(Object.keys(Code).filter((k) => Number.isNaN(Number(k))).sort());
  });

  it('reaches the merchant from a client method as a LanePaymentsError, never a ConnectError', async () => {
    const lane = over((r) =>
      r.service(BillingService, {
        emitCharge: async () => {
          throw new ConnectError('unknown API key', Code.Unauthenticated);
        },
      }),
    );
    const err = await lane.asMerchant().emitCharge({checkoutId: 'chk_1', lineItemId: 'p'}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).not.toBeInstanceOf(ConnectError);
    expect(err).toMatchObject({code: 'unauthorized', status: 401, message: 'unauthorized: unknown API key'});
  });
});

describe('LanePaymentsError.code', () => {
  it('is one named code, never an http_<status> string', () => {
    expectTypeOf<LanePaymentsError['code']>().toEqualTypeOf<LanePaymentsErrorCode>();
    expectTypeOf<'http_500'>().not.toMatchTypeOf<LanePaymentsErrorCode>();
    expectTypeOf<'checkout_closed' | 'unauthorized' | 'internal' | 'unavailable'>().toMatchTypeOf<LanePaymentsErrorCode>();
  });
});
