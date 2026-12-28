import {MethodOptions_IdempotencyLevel as Level} from '@bufbuild/protobuf/wkt';
import {describe, expect, it} from 'vitest';
import {SERVICES} from './services.js';

const ALL = Object.values(SERVICES);

const READS = [
  'GetQuote',
  'GetCheckout',
  'ListCheckoutMandates',
  'GetCheckoutMandateGraph',
  'ListLineItems',
  'GetLineItem',
  'ListIdentities',
  'GetIdentity',
  'GetIdentityHistory',
];
const IDEMPOTENT = ['FreezeQuote', 'OpenCheckout', 'CloseCheckout', 'CancelCheckout', 'UpdateCheckoutReceipt', 'ArchiveLineItem', 'EmitCharges'];

describe('the idempotency level of each rpc', () => {
  it('marks every read NO_SIDE_EFFECTS, the freeze, the checkout lifecycle rpcs, the keyed batch and archive IDEMPOTENT, and no other rpc', () => {
    const levels = Object.fromEntries(ALL.flatMap((s) => s.methods.map((m) => [`${s.typeName}/${m.name}`, m.idempotency])));
    expect(Object.keys(levels)).toHaveLength(44);
    const expected = Object.fromEntries(
      Object.keys(levels).map((path) => {
        const name = path.split('/')[1]!;
        return [path, READS.includes(name) ? Level.NO_SIDE_EFFECTS : IDEMPOTENT.includes(name) ? Level.IDEMPOTENT : Level.IDEMPOTENCY_UNKNOWN];
      }),
    );
    expect(levels).toEqual(expected);
  });
});
