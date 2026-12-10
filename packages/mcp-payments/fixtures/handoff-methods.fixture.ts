import type {CheckoutHandoffPayload, SupportedPaymentMethodDescriptor} from '../src/checkout/handoff.js';

export function handoffMethod<M extends SupportedPaymentMethodDescriptor['method']>(
  handoff: CheckoutHandoffPayload,
  method: M,
): Extract<SupportedPaymentMethodDescriptor, {method: M}> | undefined {
  return handoff.supported_payment_methods.find(
    (m): m is Extract<SupportedPaymentMethodDescriptor, {method: M}> => m.method === method,
  );
}
