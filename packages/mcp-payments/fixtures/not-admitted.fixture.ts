import {PaymentNotAdmitted} from '../src/client/quote.js';

export async function failureOf(pending: Promise<unknown>): Promise<PaymentNotAdmitted['outcome']> {
  const err = await pending.then(
    () => new Error('expected PaymentNotAdmitted, and the operation was admitted'),
    (e: unknown) => e,
  );
  if (err instanceof PaymentNotAdmitted) return err.outcome;
  throw err;
}

export async function handoffOf(pending: Promise<unknown>) {
  const failure = await failureOf(pending);
  if (!('stage' in failure) || failure.stage !== 'handoff') throw new Error(`expected the handoff, got ${JSON.stringify(failure)}`);
  return failure;
}
