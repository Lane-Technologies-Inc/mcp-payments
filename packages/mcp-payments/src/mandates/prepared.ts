/**
 * @file The checks of a mandate that Lane prepared for the merchant to sign. Each compares the prepared claims of one
 * mandate kind with the call that the merchant made.
 */

import {QuoteSnapshot} from '../line-items/quote.js';
import type {LineItemPrice} from '../line-items/prices.js';
import {CURRENCY} from '../definitions.js';
import {normalizeJsonExtensions, stableJson, type JsonExtensions} from '../lib/json.js';
import {buyerFieldCodec, type BuyerField} from '../lib/proto.js';
import {CartMandate, verifyCartMandateIntegrity, type CartMandateLineTool} from './cart-mandate.js';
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

/** One mandate that Lane prepared for the merchant to sign. */
type PreparedMandate = {readonly jwtType: string; readonly claims: Readonly<Record<string, unknown>>};

/** What a mandate class builds from the prepared claims. */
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

async function mismatchAsync<B extends Built>(
  prepared: PreparedMandate,
  build: (claims: never) => B,
  issuers: readonly string[],
  fields: Readonly<Record<string, unknown>>,
  more?: (built: B) => Promise<string | undefined>,
): Promise<string | undefined> {
  const built = build(prepared.claims as never);
  if (prepared.jwtType !== built.jwtType) return 'jwt_type';
  if (!issuers.includes(prepared.claims.iss as string)) return 'iss';
  for (const [k, v] of Object.entries(fields)) if (stableJson(prepared.claims[k]) !== stableJson(v)) return k;
  if (stableJson(built.toJwtClaims()) !== stableJson(prepared.claims)) return 'claims';
  return more ? await more(built) : undefined;
}

/**
 * Answers the first field of a prepared charge receipt that does not equal the `EmitCharge` call, or `undefined`. It
 * checks `amountCents` and `discountCents` only when the call gives them. Throws `TypeError` for claims that build no
 * `ChargeReceipt`.
 */
export function chargeReceiptMismatch(
  prepared: PreparedMandate,
  call: {
    issuers: readonly string[];
    checkoutId: string;
    lineItemId?: string;
    idempotencyKey: string;
    amountCents?: number;
    usage?: ChargeUsageInput;
    discountCents?: number;
    reason?: string;
    follows?: string;
    proofHash?: string;
  },
): string | undefined {
  return mismatch(prepared, (c: ChargeReceiptClaims) => new ChargeReceipt(c), call.issuers, {
    proof_hash: call.proofHash || undefined,
    checkout_id: call.checkoutId,
    line_item_id: call.lineItemId || undefined,
    idempotency_key: call.idempotencyKey,
    reason: call.reason || undefined,
    follows: call.follows || undefined,
    usage: call.usage ? CHARGE_USAGE.fromInput(call.usage) : undefined,
    ...(call.amountCents !== undefined ? {amount_cents: call.amountCents} : {}),
    ...(call.discountCents !== undefined ? {discount_cents: call.discountCents} : {}),
  });
}

/** Answers the first field of a prepared order confirmation that does not equal the `CloseCheckout` call, or `undefined`. */
export async function orderConfirmationMismatch(
  prepared: PreparedMandate,
  call: {issuers: readonly string[]; checkoutId: string; orderId: string; proofHash?: string; metadata?: ReceiptMetadata},
): Promise<string | undefined> {
  return mismatchAsync(
    prepared,
    (c: ConstructorParameters<typeof OrderConfirmationMandate>[0]) => new OrderConfirmationMandate(c),
    call.issuers,
    {
      checkout_id: call.checkoutId,
      order_id: call.orderId,
      proof_hash: call.proofHash || undefined,
      metadata: normalizeReceiptMetadata(call.metadata),
    },
    async (order) => {
      await order.verifyOrderRollupHash();
      return undefined;
    },
  );
}

/**
 * Answers the first field of a prepared charge receipt that does not equal the `UpdateChargeReceipt` call, or
 * `undefined`. The proof hash that the call replaces must be the last of `prior_proof_hashes`.
 */
export function replacedChargeReceiptMismatch(
  prepared: PreparedMandate,
  call: {issuers: readonly string[]; checkoutId: string; chargeReceiptId: string; proofHash: string; replaced?: string},
): string | undefined {
  return mismatch(prepared, (c: ChargeReceiptClaims) => new ChargeReceipt(c), call.issuers, {
    jti: call.chargeReceiptId,
    checkout_id: call.checkoutId,
    proof_hash: call.proofHash,
  }, (built) => (call.replaced !== undefined && built.prior_proof_hashes?.at(-1) !== call.replaced ? 'prior_proof_hashes' : undefined));
}

/** Answers the first field of a prepared charge list attestation that does not equal the call, or `undefined`. */
export function chargeListAttestationMismatch(
  prepared: PreparedMandate,
  call: {issuers: readonly string[]; checkoutId: string; proofHash: string},
): string | undefined {
  return mismatch(prepared, (c: ConstructorParameters<typeof DeliveryAttestationMandate>[0]) => new DeliveryAttestationMandate(c), call.issuers, {
    checkout_id: call.checkoutId,
    proof_hash: call.proofHash,
  });
}

/**
 * Answers the first field of a prepared delivery attestation that does not equal the `CloseCheckout` or
 * `UpdateCheckoutReceipt` call, or `undefined`. It checks `orderId` only when the call gives one.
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

/**
 * One line item that the `FreezeQuote` call names. A line that names a stored price by `priceId` has no `price`, and no
 * prepared cart with it passes the check.
 */
export type PreparedCartLine = {lineItemId?: string; quantity: number; price?: LineItemPrice};

/** The line extension in which Lane records the stored price of a line that came with a `priceId`. */
const STORED_PRICE_EXTENSION = 'lane_price';

/** The message of the error for a `priceId` line under client signing. */
export const UNSIGNABLE_PRICE_ID =
  'client signing cannot check the amount of a line that names a priceId, because the SDK cannot read the stored price. Give the line an inline price, or use the managed signer of Lane.';

/**
 * Answers the first field of a prepared cart mandate that does not equal the `FreezeQuote` call, or `undefined`. An
 * accepted wallet outside `acceptedWallets` is a mismatch too. It checks the line items only when the call names them. A
 * prepared line that holds a stored price never passes. The SDK cannot read the stored price, so it signs no amount that
 * Lane alone set. Throws `RangeError` for a line price that its class refuses.
 */
export async function cartMandateMismatch(
  prepared: PreparedMandate,
  call: {
    resource: string;
    sub: string;
    toolName: string;
    argsHash: string;
    contractHash?: string;
    lineTools?: readonly CartMandateLineTool[];
    lines?: readonly PreparedCartLine[];
    budgetCents?: number;
    expectedTotalCents?: number;
    description?: string;
    acceptedProcessors?: readonly string[];
    acceptedWallets?: readonly string[];
    requiredBuyerFields?: readonly BuyerField[];
    quoteExtensions?: JsonExtensions;
    expiresInSeconds?: number;
  },
): Promise<string | undefined> {
  return mismatchAsync(
    prepared,
    (c: ConstructorParameters<typeof CartMandate>[0]) => new CartMandate(c),
    [call.resource],
    {sub: call.sub, currency: CURRENCY},
    async (cart) => {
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
      if (call.acceptedWallets !== undefined && (cart.accepted_wallets ?? []).some((w) => !call.acceptedWallets!.includes(w))) return 'accepted_wallets';
      if (cart.requested_buyer_fields !== undefined) {
        const allowedBuyerFields = new Set<string>(buyerFieldCodec.values);
        if (cart.requested_buyer_fields.some((f) => !allowedBuyerFields.has(f))) return 'requested_buyer_fields';
      }
      if (call.requiredBuyerFields?.length) {
        const gotBuyerFields = new Set(cart.requested_buyer_fields ?? []);
        if (call.requiredBuyerFields.some((f) => !gotBuyerFields.has(f))) return 'requested_buyer_fields';
      }
      if ('quoteExtensions' in call) {
        const expectedExtensions = normalizeJsonExtensions(call.quoteExtensions, 'quoteExtensions');
        if (stableJson(cart.extensions) !== stableJson(expectedExtensions)) return 'extensions';
      }
      if (cart.mandate_links !== undefined) return 'mandate_links';
      if (cart.tool_call.tool_name !== call.toolName) return 'tool_call.tool_name';
      if (cart.tool_call.args_hash !== call.argsHash) return 'tool_call.args_hash';
      if (call.contractHash !== undefined && cart.tool_call.contract_hash !== call.contractHash) return 'tool_call.contract_hash';
      if (stableJson(cart.line_tools ?? []) !== stableJson(call.lineTools ?? [])) return 'line_tools';
      const lineExpected = new QuoteSnapshot(cart.line_items.map((lineItem) => ({lineItem}))).expectedTotalCents;
      if (call.budgetCents !== undefined) {
        if (cart.maximum_total_cents !== call.budgetCents) return 'maximum_total_cents';
      } else if (cart.line_items.length > 0 && cart.maximum_total_cents !== lineExpected) {
        return 'maximum_total_cents';
      }
      if (call.expectedTotalCents !== undefined && cart.expected_total_cents !== call.expectedTotalCents) {
        return 'expected_total_cents';
      }
      if (call.description !== undefined) {
        const expectedDesc = call.description.trim() || undefined;
        if (cart.description !== expectedDesc) return 'description';
      }
      const integrity = await verifyCartMandateIntegrity(cart);
      if (!integrity.ok) return integrity.code === 'quote_changed' ? 'cart_hash' : 'claims';
      const stored = cart.line_items.findIndex((p) => p.extensions?.[STORED_PRICE_EXTENSION] !== undefined);
      if (stored >= 0) return `line_items[${stored}].extensions.${STORED_PRICE_EXTENSION}`;
      if (!call.lines) return undefined;
      if (call.lines.length !== cart.line_items.length) return 'line_items';
      for (const [i, line] of call.lines.entries()) {
        const p = cart.line_items[i]!;
        if (line.lineItemId !== undefined && p.id !== line.lineItemId) return `line_items[${i}].id`;
        if (p.quantity !== line.quantity) return `line_items[${i}].quantity`;
        if (line.price === undefined || stableJson(p.price) !== stableJson(line.price)) return `line_items[${i}].price`;
      }
      return undefined;
    },
  );
}
