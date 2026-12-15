/**
 * @file The cart mandate: the merchant-signed cart or budget envelope of one paid tool call, its hash, and its verify
 * function. The engine builds and signs it in `requirePayment`.
 */

import {createHash} from 'node:crypto';
import {jwtVerify, type JWTVerifyGetKey} from 'jose';
import {BillingSessionSnapshot, cartDiscountRefusal} from '../line-items/cart.js';
import {lineItemFromWire, type LineItem} from '../line-items/prices.js';
import {ALLOWED_SIG_ALGS, CURRENCY, type PaymentEnvironment} from '../definitions.js';
import {Ap2CryptoError, decodeJwtPayload, type LaneCryptoKey} from '../lib/crypto.js';
import {stableJson, type JsonExtensions} from '../lib/json.js';
import type {BuyerField} from '../lib/proto.js';
import {AP2Mandate, type AP2MandateBaseInit, type MandateLink} from './mandate.js';

/**
 * MCP tool invocation commitment embedded inside AP2 `CartMandate`.
 */
export type CartMandateToolCall = {
  /** MCP tool name being invoked (e.g. `generate_report`, `book_seat`, `embed_text`). */
  tool_name: string;
  /** SHA-256 of canonical MCP tool schema + `lane/price` contract (from `tools/list`). */
  contract_hash?: string;
  /** SHA-256 of canonical JSON tool arguments (`argsHash(args)`). */
  args_hash: string;
};

/**
 * Deterministic `sha256:<hex>` hash over the canonical economic, line-item, budget, and
 * tool-call terms of a paid MCP tool `CartMandate`.
 */
export function computeCartHash(input: {
  resource: string;
  checkoutId: string;
  sessionOwner: string;
  environment?: PaymentEnvironment;
  toolCall: CartMandateToolCall;
  lineItems: readonly LineItem[];
  maximumTotalCents: number;
  predictedBudgetCents?: number;
  description?: string;
  requestedBuyerFields?: readonly BuyerField[];
  extensions?: JsonExtensions;
  mandateLinks?: readonly MandateLink[];
  acceptedProcessors: readonly string[];
}): string {
  if (!input.checkoutId) {
    throw new TypeError('computeCartHash requires checkoutId');
  }
  const predictedBudgetCents = input.predictedBudgetCents ?? input.maximumTotalCents;
  const canonical: Record<string, unknown> = {
    accepted_processors: [...new Set(input.acceptedProcessors)].sort(),
    checkout_id: input.checkoutId,
    currency: CURRENCY,
    line_items: input.lineItems,
    maximum_total_cents: input.maximumTotalCents,
    predicted_budget_cents: predictedBudgetCents,
    resource: input.resource,
    session_owner: input.sessionOwner,
    tool_call: {
      args_hash: input.toolCall.args_hash,
      ...(input.toolCall.contract_hash !== undefined ? {contract_hash: input.toolCall.contract_hash} : {}),
      tool_name: input.toolCall.tool_name,
    },
  };
  if (input.environment !== undefined) canonical.environment = input.environment;
  if (input.description !== undefined && input.description.trim() !== '') {
    canonical.description = input.description.trim();
  }
  if (input.requestedBuyerFields !== undefined && input.requestedBuyerFields.length > 0) {
    canonical.requested_buyer_fields = [...new Set(input.requestedBuyerFields)].sort();
  }
  if (input.extensions !== undefined && Object.keys(input.extensions).length > 0) {
    canonical.extensions = input.extensions;
  }
  if (input.mandateLinks !== undefined && input.mandateLinks.length > 0) {
    canonical.mandate_links = input.mandateLinks.map((l) => ({
      rel: l.rel,
      targetId: l.targetId,
      ...(l.targetHash ? {targetHash: l.targetHash} : {}),
    }));
  }
  return `sha256:${createHash('sha256').update(stableJson(canonical)).digest('hex')}`;
}

/**
 * The merchant-signed AP2 cart mandate of one checkout (`typ` `ap2+cart+jwt`, `vct` `mandate.checkout.1`). It holds
 * the optional line items, the predicted budget, the maximum in integer cents, the tool call, and the accepted
 * processors. `iat` and `exp` are Unix seconds. Its id and its checkout id are `checkout_id`, and its `mandateHash`
 * is `cart_hash`. The engine constructs it in `requirePayment`; `fromJws` and `verifyJws` read one back.
 */
export class CartMandate extends AP2Mandate<'cart'> {
  override get kind(): 'cart' {
    return 'cart';
  }
  override get jwtType(): string {
    return 'ap2+cart+jwt';
  }
  override get vct(): 'mandate.checkout.1' {
    return 'mandate.checkout.1';
  }

  declare readonly iss: string;
  declare readonly sub: string;
  declare readonly jti: string;
  declare readonly iat: number;
  declare readonly exp: number;

  /** Unique paid tool-call checkout identifier (`chk_...`). */
  readonly checkout_id: string;
  /** Canonical `sha256:<hex>` digest over ALL committed economic, line-item, budget, and tool-call terms. */
  readonly cart_hash: string;
  /** Sandbox or live, stamped by the Lane signer from the API key; absent on a local self-managed signature. */
  declare readonly environment?: PaymentEnvironment;
  /** Bound MCP tool invocation (wire-level execution tamper lock). */
  readonly tool_call: CartMandateToolCall;
  /** Authoritative list of buyer-facing line item snapshots (may be empty for a budget-only checkout; zero merchant-private `metadata`). */
  readonly line_items: readonly LineItem[];
  /** Maximum budget requested by the merchant for this checkout, in integer cents. */
  readonly maximum_total_cents: number;
  /** Predicted spend derived from `line_items` (including rated variable estimates) or explicit budget. */
  readonly predicted_budget_cents: number;
  /** Optional buyer-facing checkout summary (especially useful for budget-only checkouts without line items). */
  declare readonly description?: string;
  /** Buyer fields the merchant requests; the wallet discloses them on `OpenPaymentMandate.buyer`. Committed into `cart_hash`. */
  declare readonly requested_buyer_fields?: readonly BuyerField[];
  /** Always `USD`: Lane prices every cart in USD. */
  readonly currency: typeof CURRENCY;
  readonly accepted_processors: readonly string[];

  constructor(
    init: AP2MandateBaseInit & {
      vct?: 'mandate.checkout.1';
      iss: string;
      sub: string;
      jti: string;
      iat: number;
      exp: number;
      checkout_id: string;
      cart_hash: string;
      environment?: PaymentEnvironment;
      tool_call: CartMandateToolCall;
      line_items: readonly LineItem[];
      maximum_total_cents: number;
      predicted_budget_cents?: number;
      description?: string;
      requested_buyer_fields?: readonly BuyerField[];
      currency: typeof CURRENCY;
      accepted_processors: readonly string[];
    },
  ) {
    super(init);
    this.checkout_id = init.checkout_id;
    this.cart_hash = init.cart_hash;
    if (init.environment !== undefined) (this as {environment?: PaymentEnvironment}).environment = init.environment;
    this.tool_call = init.tool_call;
    this.line_items = init.line_items.map(lineItemFromWire);
    this.maximum_total_cents = init.maximum_total_cents;
    this.predicted_budget_cents = init.predicted_budget_cents ?? init.maximum_total_cents;
    if (init.description !== undefined && init.description.trim() !== '') {
      (this as {description?: string}).description = init.description.trim();
    }
    if (init.requested_buyer_fields !== undefined && init.requested_buyer_fields.length > 0) {
      (this as {requested_buyer_fields?: readonly BuyerField[]}).requested_buyer_fields = [
        ...new Set(init.requested_buyer_fields),
      ];
    }
    this.currency = init.currency;
    this.accepted_processors = init.accepted_processors;
  }

  /**
   * What the cart is due now, in integer cents: `BillingSessionSnapshot.dueNowCents` of its line items.
   */
  get dueNowCents(): number {
    return new BillingSessionSnapshot(this.line_items.map((lineItem) => ({lineItem}))).dueNowCents;
  }

  /** What the line items sum to for the predicted budget: `BillingSessionSnapshot.predictedBudgetCents` of its line items. */
  get predictedLineBudgetCents(): number {
    return new BillingSessionSnapshot(this.line_items.map((lineItem) => ({lineItem}))).predictedBudgetCents;
  }

  /** Recomputes the canonical `cart_hash` from this mandate's claims. */
  computedCartHash(): string {
    return computeCartHash({
      resource: this.iss,
      checkoutId: this.checkout_id,
      sessionOwner: this.sub,
      ...(this.environment !== undefined ? {environment: this.environment} : {}),
      toolCall: this.tool_call,
      lineItems: this.line_items,
      maximumTotalCents: this.maximum_total_cents,
      predictedBudgetCents: this.predicted_budget_cents,
      ...(this.description !== undefined ? {description: this.description} : {}),
      ...(this.requested_buyer_fields ? {requestedBuyerFields: this.requested_buyer_fields} : {}),
      ...(this.extensions ? {extensions: this.extensions} : {}),
      ...(this.mandate_links ? {mandateLinks: this.mandate_links} : {}),
      acceptedProcessors: this.accepted_processors,
    });
  }

  override get id(): string {
    return this.explicitId ?? this.checkout_id;
  }

  override get checkoutId(): string {
    return this.explicitCheckoutId ?? this.checkout_id;
  }

  override mandateHash(): string {
    return this.cart_hash || super.mandateHash();
  }

  static from(input: CartMandate | ConstructorParameters<typeof CartMandate>[0]): CartMandate {
    return input instanceof CartMandate ? input : new CartMandate(input);
  }

  /** Decodes a compact JWS without a signature check. Throws `RangeError` for a line price that its class refuses. */
  static fromJws(jws: string): CartMandate {
    return new CartMandate({...decodeJwtPayload<ConstructorParameters<typeof CartMandate>[0]>(jws), jws});
  }

  /**
   * Verifies the signature, the `typ`, the expiry, and the canonical `cart_hash` of a compact JWS and answers its
   * `CartMandate`. Throws `RangeError` for a line price that its class refuses and `Ap2CryptoError` when `cart_hash`
   * does not match the recomputed canonical cart claims.
   */
  static async verifyJws(
    jws: string,
    verifyKey: LaneCryptoKey | JWTVerifyGetKey,
    options?: {now?: () => number},
  ): Promise<CartMandate> {
    const currentDate = options?.now ? new Date(options.now() * 1000) : undefined;
    const {payload} = await jwtVerify(jws, verifyKey as LaneCryptoKey, {
      algorithms: [...ALLOWED_SIG_ALGS],
      typ: 'ap2+cart+jwt',
      ...(currentDate ? {currentDate} : {}),
    });
    const cart = new CartMandate({...(payload as unknown as ConstructorParameters<typeof CartMandate>[0]), jws});
    const integrity = verifyCartMandateIntegrity(cart);
    if (!integrity.ok) {
      throw Object.assign(new Ap2CryptoError(integrity.message), {code: integrity.code});
    }
    return cart;
  }
}

/** Result of verifying the canonical claims and recomputed `cart_hash` of a `CartMandate`. */
export type CartMandateIntegrityResult =
  | {ok: true; cartHash: string}
  | {ok: false; code: 'ap2_cart_hash_mismatch' | 'invalid_request'; message: string};

/**
 * Verifies the structural claims, budget bounds, discount invariants, and recomputed `cart_hash` of a `CartMandate`
 * so a processor or wallet never trusts a merchant-supplied `cart_hash` string blindly.
 */
export function verifyCartMandateIntegrity(cart: CartMandate): CartMandateIntegrityResult {
  if (typeof cart.iss !== 'string' || cart.iss.trim() === '') {
    return {ok: false, code: 'invalid_request', message: 'CartMandate iss is required'};
  }
  if (typeof cart.sub !== 'string' || cart.sub.trim() === '') {
    return {ok: false, code: 'invalid_request', message: 'CartMandate sub is required'};
  }
  if (typeof cart.checkout_id !== 'string' || cart.checkout_id.trim() === '') {
    return {ok: false, code: 'invalid_request', message: 'CartMandate checkout_id is required'};
  }
  if (cart.currency !== CURRENCY) {
    return {ok: false, code: 'invalid_request', message: `CartMandate currency must be ${CURRENCY}`};
  }
  if (
    !cart.tool_call ||
    typeof cart.tool_call !== 'object' ||
    typeof cart.tool_call.tool_name !== 'string' ||
    typeof cart.tool_call.args_hash !== 'string' ||
    (cart.tool_call.contract_hash !== undefined && typeof cart.tool_call.contract_hash !== 'string')
  ) {
    return {ok: false, code: 'invalid_request', message: 'CartMandate tool_call is invalid'};
  }
  if (
    !Array.isArray(cart.accepted_processors) ||
    cart.accepted_processors.length === 0 ||
    cart.accepted_processors.some((p) => typeof p !== 'string' || p.trim() === '')
  ) {
    return {ok: false, code: 'invalid_request', message: 'CartMandate accepted_processors must be a non-empty list'};
  }
  if (!Number.isSafeInteger(cart.maximum_total_cents) || cart.maximum_total_cents < 0) {
    return {ok: false, code: 'invalid_request', message: 'CartMandate maximum_total_cents must be a non-negative integer'};
  }
  if (!Number.isSafeInteger(cart.predicted_budget_cents) || cart.predicted_budget_cents < 0) {
    return {ok: false, code: 'invalid_request', message: 'CartMandate predicted_budget_cents must be a non-negative integer'};
  }
  if (cart.predicted_budget_cents > cart.maximum_total_cents) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `CartMandate predicted_budget_cents (${cart.predicted_budget_cents}) cannot exceed maximum_total_cents (${cart.maximum_total_cents})`,
    };
  }
  if (!Array.isArray(cart.line_items)) {
    return {ok: false, code: 'invalid_request', message: 'CartMandate line_items must be an array'};
  }
  if (cart.line_items.length === 0) {
    if (cart.maximum_total_cents < 1) {
      return {
        ok: false,
        code: 'invalid_request',
        message: 'CartMandate without line_items requires positive maximum_total_cents',
      };
    }
  } else {
    for (const line of cart.line_items) {
      if (
        typeof line.id !== 'string' ||
        line.id.trim() === '' ||
        typeof line.title !== 'string' ||
        line.title.trim() === '' ||
        !Number.isSafeInteger(line.quantity) ||
        line.quantity < 1
      ) {
        return {ok: false, code: 'invalid_request', message: 'CartMandate line item is invalid'};
      }
    }
    const discountError = cartDiscountRefusal(cart.line_items);
    if (discountError) {
      return {ok: false, code: 'invalid_request', message: discountError};
    }
    const derivedPredicted = cart.predictedLineBudgetCents;
    if (cart.predicted_budget_cents < derivedPredicted) {
      return {
        ok: false,
        code: 'invalid_request',
        message: `CartMandate predicted_budget_cents (${cart.predicted_budget_cents}) is below line items predicted total (${derivedPredicted})`,
      };
    }
  }
  const computed = cart.computedCartHash();
  if (cart.cart_hash !== computed) {
    return {
      ok: false,
      code: 'ap2_cart_hash_mismatch',
      message: 'CartMandate cart_hash does not match canonical cart claims',
    };
  }
  return {ok: true, cartHash: computed};
}

/**
 * Decodes a stored `CartMandate` compact JWS back into a `CartMandate` instance. Throws `RangeError` for a line price
 * that its class refuses.
 */
export function decodeCartMandateJws(jws: string): CartMandate {
  return CartMandate.fromJws(jws);
}

/**
 * Verifies the signature, the `typ` and the expiry of a cart mandate JWS, and answers the `CartMandate`.
 * `options.now` answers Unix seconds and replaces the clock. Throws `RangeError` for a line price that its class
 * refuses.
 */
export async function verifyCartMandateJws(
  jws: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options?: {now?: () => number},
): Promise<CartMandate> {
  return CartMandate.verifyJws(jws, verifyKey, options);
}
