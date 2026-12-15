import {MethodOptions_IdempotencyLevel as Level} from '@bufbuild/protobuf/wkt';
import {describe, expect, it} from 'vitest';
import {PROCESSOR_SERVICES} from './services.js';

const SERVICES = Object.values(PROCESSOR_SERVICES);

const READS = [
  'GetCart',
  'GetCheckout',
  'ListCheckoutMandates',
  'GetCheckoutMandateGraph',
  'ListLineItems',
  'GetLineItem',
  'ListIdentities',
  'GetIdentity',
  'GetIdentityHistory',
  'ListIdentityPaymentMethods',
  'ListCustomerPaymentMethods',
  'GetSession',
  'ListSessionPaymentMethods',
  'ListBuyerPaymentMethods',
  'GetApprovalCheckout',
];
const IDEMPOTENT = ['ArchiveLineItem', 'DetachPaymentMethod', 'EmitCharges', 'DetachBuyerPaymentMethod'];

describe('the idempotency level of each rpc', () => {
  it('marks every read NO_SIDE_EFFECTS, the keyed batch and the deletes IDEMPOTENT, and no other rpc', () => {
    const levels = Object.fromEntries(SERVICES.flatMap((s) => s.methods.map((m) => [m.name, m.idempotency])));
    expect(Object.keys(levels)).toHaveLength(54);
    const expected = Object.fromEntries(
      Object.keys(levels).map((name) => [
        name,
        READS.includes(name) ? Level.NO_SIDE_EFFECTS : IDEMPOTENT.includes(name) ? Level.IDEMPOTENT : Level.IDEMPOTENCY_UNKNOWN,
      ]),
    );
    expect(levels).toEqual(expected);
  });
});
