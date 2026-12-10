/**
 * @file The checks of a mandate that Lane prepared for the merchant to sign: one function per mandate kind, which
 * compares the prepared claims with the call that the merchant made.
 */

import {Cart} from '../catalog/cart.js';
import type {CartLinePrice} from '../catalog/prices.js';
import {CURRENCY} from '../definitions.js';
import {normalizeJsonExtensions, stableJson, type JsonExtensions} from '../lib/json.js';
import {buyerFieldCodec, type BuyerField} from '../lib/proto.js';
import {CartMandate, computeCartHash} from './cart-mandate.js';
import {normalizeReceiptMetadata, type ReceiptMetadata} from './mandate.js';
import {
  CHARGE_USAGE,
  ChargeReceipt,
  DeliveryAttestationMandate,
  OrderConfirmationMandate,
  type ChargeReceiptClaims,
  type ChargeUsageInput,
} from './receipts.js';

const MAX_CART_LIFETIME_SECONDS = 86_400;

/** One mandate that Lane prepared: the JWS `typ` and the claims to sign. */
export type PreparedMandate = {readonly jwtType: string; readonly claims: Readonly<Record<string, unknown>>};

/** The mandate that the class of a prepared mandate builds from its claims. */
type Built = {readonly jwtType: string; readonly iss?: string; toJwtClaims(): object};

function mismatch<B extends Built>(
  prepared: PreparedMandate,
  build: (claims: never) => B,
  issuers: readonly string[],
  fields: Readonly<Record<string, unknown>>,
  more?: (built: B) => string | undefined,
): string | undefined {
  const built = build(prepared.claims as never);
  if (prepared.jwtType !== built.jwtType) return 'jwt_type';
  if (!issuers.includes(prepared.claims.iss as string)) return 'iss';
  for (const [k, v] of Object.entries(fields)) if (stableJson(prepared.claims[k]) !== stableJson(v)) return k;
  if (stableJson(built.toJwtClaims()) !== stableJson(prepared.claims)) return 'claims';
  return more?.(built);
}

/**
 * Answers the first field of a prepared charge receipt that does not equal the `EmitCharge` call, or `undefined`.
 * `amountCents` is checked only when the call passed one. Throws `TypeError` for claims that build no `ChargeReceipt`.
 */
export function chargeReceiptMismatch(
  prepared: PreparedMandate,
  call: {
    issuers: readonly string[];
    checkoutId: string;
    productId: string;
    idempotencyKey: string;
    amountCents?: number;
    usage?: ChargeUsageInput;
    discountCents?: number;
    reason?: string;
    follows?: string;
  },
): string | undefined {
  return mismatch(prepared, (c: ChargeReceiptClaims) => new ChargeReceipt(c), call.issuers, {
    checkout_id: call.checkoutId,
    product_id: call.productId,
    idempotency_key: call.idempotencyKey,
    reason: call.reason || undefined,
    follows: call.follows || undefined,
    usage: call.usage ? CHARGE_USAGE.fromInput(call.usage) : undefined,
    ...(call.amountCents !== undefined ? {amount_cents: call.amountCents} : {}),
    ...(call.discountCents !== undefined ? {discount_cents: call.discountCents} : {}),
  });
}

/** Answers the first field of a prepared order confirmation that does not equal the `CloseCheckout` call, or `undefined`. */
export function orderConfirmationMismatch(
  prepared: PreparedMandate,
  call: {issuers: readonly string[]; checkoutId: string; orderId: string; proofHash?: string; metadata?: ReceiptMetadata},
): string | undefined {
  return mismatch(prepared, (c: ConstructorParameters<typeof OrderConfirmationMandate>[0]) => new OrderConfirmationMandate(c), call.issuers, {
    checkout_id: call.checkoutId,
    order_id: call.orderId,
    proof_hash: call.proofHash || undefined,
    metadata: normalizeReceiptMetadata(call.metadata),
  });
}

/**
 * Answers the first field of a prepared delivery attestation that does not equal the `CloseCheckout` or
 * `UpdateCheckoutReceipt` call, or `undefined`. `orderId` is checked only when the call names one.
 */
export function deliveryAttestationMismatch(
  prepared: PreparedMandate,
  call: {issuers: readonly string[]; checkoutId: string; orderId?: string; proofHash: string; metadata?: ReceiptMetadata},
): string | undefined {
  return mismatch(prepared, (c: ConstructorParameters<typeof DeliveryAttestationMandate>[0]) => new DeliveryAttestationMandate(c), call.issuers, {
    checkout_id: call.checkoutId,
    proof_hash: call.proofHash,
    metadata: normalizeReceiptMetadata(call.metadata),
    ...(call.orderId !== undefined ? {order_id: call.orderId} : {}),
  });
}

/** One cart line that the `RequirePayment` call names: its product id when the call names one, its quantity and its price. */
export type PreparedCartLine = {productId?: string; quantity: number; price: CartLinePrice};

/**
 * Answers the first field of a prepared cart mandate that does not equal the `RequirePayment` call, or `undefined`:
 * the resource, the caller, the tool call, the currency, the expiry window, the accepted processors, the requested
 * buyer fields, the extensions, a `maximum_total_cents` that is the quoted total of the lines, a `cart_hash` over the
 * claims, and the lines when the call names them. Throws `RangeError` for a line price that its class refuses.
 */
export function cartMandateMismatch(
  prepared: PreparedMandate,
  call: {
    resource: string;
    sub: string;
    toolName: string;
    argsHash: string;
    contractHash?: string;
    lines?: readonly PreparedCartLine[];
    acceptedProcessors?: readonly string[];
    requiredBuyerFields?: readonly BuyerField[];
    cartExtensions?: JsonExtensions;
    expiresInSeconds?: number;
  },
): string | undefined {
  return mismatch(
    prepared,
    (c: ConstructorParameters<typeof CartMandate>[0]) => new CartMandate(c),
    [call.resource],
    {sub: call.sub, currency: CURRENCY},
    (cart) => {
      if (typeof cart.iat !== 'number' || !Number.isSafeInteger(cart.iat) || cart.iat <= 0) return 'iat';
      if (typeof cart.exp !== 'number' || !Number.isSafeInteger(cart.exp) || cart.exp <= cart.iat) return 'exp';
      const lifetime = cart.exp - cart.iat;
      if (call.expiresInSeconds !== undefined ? lifetime !== call.expiresInSeconds : lifetime > MAX_CART_LIFETIME_SECONDS) {
        return 'exp';
      }
      if (
        !Array.isArray(cart.accepted_processors) ||
        cart.accepted_processors.length === 0 ||
        cart.accepted_processors.some((p) => typeof p !== 'string' || p.trim() === '')
      ) {
        return 'accepted_processors';
      }
      if (call.acceptedProcessors !== undefined) {
        const expectedProcessors = [...new Set(call.acceptedProcessors)].sort();
        const gotProcessors = [...new Set(cart.accepted_processors)].sort();
        if (stableJson(gotProcessors) !== stableJson(expectedProcessors)) return 'accepted_processors';
        if (cart.aud !== undefined) {
          const audList = Array.isArray(cart.aud) ? cart.aud : [cart.aud];
          if (audList.length === 0 || audList.some((a) => !expectedProcessors.includes(a))) return 'aud';
        }
      }
      if (cart.requested_buyer_fields !== undefined) {
        const allowedBuyerFields = new Set<string>(buyerFieldCodec.values);
        if (cart.requested_buyer_fields.some((f) => !allowedBuyerFields.has(f))) return 'requested_buyer_fields';
      }
      if (call.requiredBuyerFields?.length) {
        const gotBuyerFields = new Set(cart.requested_buyer_fields ?? []);
        if (call.requiredBuyerFields.some((f) => !gotBuyerFields.has(f))) return 'requested_buyer_fields';
      }
      if ('cartExtensions' in call) {
        const expectedExtensions = normalizeJsonExtensions(call.cartExtensions, 'cartExtensions');
        if (stableJson(cart.extensions) !== stableJson(expectedExtensions)) return 'extensions';
      }
      if (cart.mandate_links !== undefined) return 'mandate_links';
      if (cart.tool_call.tool_name !== call.toolName) return 'tool_call.tool_name';
      if (cart.tool_call.args_hash !== call.argsHash) return 'tool_call.args_hash';
      if (call.contractHash !== undefined && cart.tool_call.contract_hash !== call.contractHash) return 'tool_call.contract_hash';
      if (new Cart(cart.products.map((product) => ({product}))).quotedCents !== cart.maximum_total_cents) return 'maximum_total_cents';
      const hash = computeCartHash({
        resource: cart.iss,
        checkoutId: cart.checkout_id,
        sessionOwner: cart.sub,
        ...(cart.environment !== undefined ? {environment: cart.environment} : {}),
        toolCall: cart.tool_call,
        products: cart.products,
        maximumTotalCents: cart.maximum_total_cents,
        ...(cart.requested_buyer_fields ? {requestedBuyerFields: cart.requested_buyer_fields} : {}),
        ...(cart.extensions ? {extensions: cart.extensions} : {}),
        ...(cart.mandate_links ? {mandateLinks: cart.mandate_links} : {}),
        acceptedProcessors: cart.accepted_processors,
      });
      if (hash !== cart.cart_hash) return 'cart_hash';
      if (!call.lines) return undefined;
      if (call.lines.length !== cart.products.length) return 'products';
      for (const [i, line] of call.lines.entries()) {
        const p = cart.products[i]!;
        if (line.productId !== undefined && p.product_id !== line.productId) return `products[${i}].product_id`;
        if (p.quantity !== line.quantity) return `products[${i}].quantity`;
        if (stableJson(p.price) !== stableJson(line.price)) return `products[${i}].price`;
      }
      return undefined;
    },
  );
}
