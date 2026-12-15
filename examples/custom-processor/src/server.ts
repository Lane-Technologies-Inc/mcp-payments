/**
 * @file Standalone reference implementation of the mandate-only payment processor services (`CheckoutService`,
 * `BillingService`, `DisputeService`) and the wallet `CheckoutService` at each `checkout_url`, using only
 * `@getonlane/mcp-payments-proto`, `@bufbuild/protobuf`, `@connectrpc/connect`, and `jose`. Zero dependency on the
 * merchant SDK `@getonlane/mcp-payments`, zero catalog state, zero session carts, and zero merchant `customer_id` CRM
 * bindings: every transition crosses the wire as a signed AP2 mandate or charge receipt JWS.
 */

import {createHash, createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {create, toBinary} from '@bufbuild/protobuf';
import {timestampFromMs} from '@bufbuild/protobuf/wkt';
import type {JsonObject} from '@bufbuild/protobuf';
import {Code, ConnectError, createConnectRouter, createContextKey, createContextValues, type ConnectRouter, type HandlerContext, type Interceptor, type ServiceImpl} from '@connectrpc/connect';
import {createFetchHandler, universalServerRequestFromFetch, universalServerResponseToFetch} from '@connectrpc/connect/protocol';
import {SignJWT, decodeJwt, generateKeyPair, jwtVerify, type CryptoKey as JoseCryptoKey, type JWTPayload, type KeyObject as JoseKeyObject} from 'jose';
import {RecurrenceFrequency, RefusalCode} from '@getonlane/mcp-payments-proto';
import {
  AttributionStatus,
  BillingService,
  ChargeRecordedSchema,
  CheckoutPricingUpdatedSchema,
  CheckoutReversedSchema,
  CheckoutService,
  CheckoutSessionSchema,
  CheckoutSessionStatus,
  DisputeEvidenceReceiptSchema,
  DisputeEvidenceStatus,
  DisputeService,
  ReauthorizationRequiredSchema,
  ReversalStatus,
  SessionSubscriptionSchema,
  SubscriptionRecordedSchema,
  SubscriptionStatus,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {CheckoutSchema as WalletCheckoutSchema, CheckoutService as WalletCheckoutService, CheckoutStatus as WalletCheckoutStatus} from '@getonlane/mcp-payments-proto/wallet/v1';

const API_VERSION = '2026-12-08';
const API_VERSION_HEADER = 'mcp-payments-version';

/** Signing key pair used by the processor to sign `PaymentReceiptMandate` JWSs. */
export type ProcessorSigningKey = {
  kid: string;
  alg: 'ES256' | 'EdDSA' | 'RS256';
  privateKey: JoseCryptoKey | JoseKeyObject;
  publicKey: JoseCryptoKey | JoseKeyObject;
};

/** Server-side authentication method accepted by `createCustomProcessor`. */
export type CustomProcessorAuthConfig =
  | {readonly type: 'bearer_api_key'; readonly apiKey: string | readonly string[]}
  | {readonly type: 'api_key_header'; readonly apiKey: string | readonly string[]; readonly headerName?: string}
  | {readonly type: 'basic'; readonly username: string; readonly password: string}
  | {readonly type: 'oauth2_client_credentials'; readonly tokenUrl?: string; readonly scopes?: readonly string[]; readonly verifyToken: (token: string) => boolean | Promise<boolean>}
  | {readonly type: 'hmac_sha256'; readonly secrets: Readonly<Record<string, string>>; readonly headerName?: string; readonly timestampHeader?: string; readonly keyIdHeader?: string; readonly toleranceSeconds?: number; readonly now?: () => number}
  | {readonly type: 'mtls'; readonly verifyPeer?: (headers: Headers) => boolean | Promise<boolean>}
  | {readonly type: 'none'};

/** Configuration for `createCustomProcessor`. */
export type CustomProcessorOptions = {
  auth: CustomProcessorAuthConfig;
  baseUrl?: string;
  processorKey?: ProcessorSigningKey;
  merchantPublicKey?: JoseCryptoKey | JoseKeyObject;
  walletPublicKey?: JoseCryptoKey | JoseKeyObject;
};

function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

function providerAuthJsonOf(auth: CustomProcessorAuthConfig) {
  switch (auth.type) {
    case 'bearer_api_key':
      return {authScheme: 'AUTH_SCHEME_BEARER_API_KEY' as const};
    case 'none':
      return {authScheme: 'AUTH_SCHEME_NONE' as const};
    case 'mtls':
      return {authScheme: 'AUTH_SCHEME_MTLS' as const};
    case 'basic':
      return {authScheme: 'AUTH_SCHEME_BASIC' as const};
    case 'api_key_header':
      return {
        authScheme: 'AUTH_SCHEME_API_KEY_HEADER' as const,
        ...(auth.headerName ? {auth: {headerName: auth.headerName}} : {}),
      };
    case 'oauth2_client_credentials': {
      const details = {
        ...(auth.tokenUrl ? {tokenUrl: auth.tokenUrl} : {}),
        ...(auth.scopes?.length ? {scopes: [...auth.scopes]} : {}),
      };
      return {
        authScheme: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS' as const,
        ...(Object.keys(details).length > 0 ? {auth: details} : {}),
      };
    }
    case 'hmac_sha256': {
      const details = {
        ...(auth.headerName ? {headerName: auth.headerName} : {}),
        ...(auth.timestampHeader ? {timestampHeader: auth.timestampHeader} : {}),
        ...(auth.keyIdHeader ? {keyIdHeader: auth.keyIdHeader} : {}),
      };
      return {
        authScheme: 'AUTH_SCHEME_HMAC_SHA256' as const,
        ...(Object.keys(details).length > 0 ? {auth: details} : {}),
      };
    }
  }
}

async function verifyProcessorAuth(auth: CustomProcessorAuthConfig, req: Parameters<ReturnType<Interceptor>>[0]): Promise<boolean> {
  switch (auth.type) {
    case 'none':
      return true;
    case 'mtls':
      return auth.verifyPeer ? Boolean(await auth.verifyPeer(req.header)) : true;
    case 'bearer_api_key': {
      const raw = req.header.get('authorization');
      if (!raw || !raw.startsWith('Bearer ')) return false;
      const provided = raw.slice('Bearer '.length).trim();
      const keys = typeof auth.apiKey === 'string' ? [auth.apiKey] : auth.apiKey;
      return provided !== '' && keys.some((k) => constantTimeEquals(provided, k.trim()));
    }
    case 'api_key_header': {
      const header = (auth.headerName ?? 'x-api-key').toLowerCase();
      const provided = req.header.get(header)?.trim();
      if (!provided) return false;
      const keys = typeof auth.apiKey === 'string' ? [auth.apiKey] : auth.apiKey;
      return keys.some((k) => constantTimeEquals(provided, k.trim()));
    }
    case 'basic': {
      const raw = req.header.get('authorization');
      if (!raw || !raw.startsWith('Basic ')) return false;
      const decoded = Buffer.from(raw.slice('Basic '.length).trim(), 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep <= 0) return false;
      return constantTimeEquals(decoded.slice(0, sep), auth.username) && constantTimeEquals(decoded.slice(sep + 1), auth.password);
    }
    case 'oauth2_client_credentials': {
      const raw = req.header.get('authorization');
      if (!raw || !raw.startsWith('Bearer ')) return false;
      const token = raw.slice('Bearer '.length).trim();
      return token !== '' && Boolean(await auth.verifyToken(token));
    }
    case 'hmac_sha256': {
      if (req.stream) return false;
      const keyId = req.header.get((auth.keyIdHeader ?? 'x-key-id').toLowerCase())?.trim();
      const ts = req.header.get((auth.timestampHeader ?? 'x-timestamp').toLowerCase())?.trim();
      const sig = req.header.get((auth.headerName ?? 'x-signature').toLowerCase())?.trim();
      if (!keyId || !ts || !sig || !/^\d+$/.test(ts)) return false;
      const nowSec = Math.floor((auth.now ?? Date.now)() / 1000);
      if (Math.abs(nowSec - Number(ts)) > (auth.toleranceSeconds ?? 300)) return false;
      const secret = auth.secrets[keyId];
      if (!secret) return false;
      const bodyHash = createHash('sha256').update(toBinary(req.method.input, req.message)).digest('hex');
      const expected = `v1=${createHmac('sha256', secret).update(`${ts}\n/${req.service.typeName}/${req.method.name}\n${bodyHash}`).digest('hex')}`;
      return constantTimeEquals(sig, expected);
    }
  }
}

type ProofEvidence = string | Uint8Array | Record<string, unknown>;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function hashProofEvidence(evidence: ProofEvidence): string {
  const bytes =
    evidence instanceof Uint8Array
      ? evidence
      : typeof evidence === 'string'
        ? Buffer.from(evidence, 'utf8')
        : Buffer.from(canonicalJson(evidence), 'utf8');
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

async function generateProcessorKey(kid: string): Promise<ProcessorSigningKey> {
  const {privateKey, publicKey} = await generateKeyPair('ES256', {extractable: true});
  return {kid, alg: 'ES256', privateKey, publicKey};
}

type UnitRateClaim = {
  unit: string;
  unit_price_cents: number;
  per_units?: number;
  estimated_units?: string;
};

type ChargeUsageClaim = {
  quantity: string;
  unit: string;
  period_start?: string;
  period_end?: string;
};

type OrderLineTotalClaim = {
  line_item_id?: string;
  gross_cents: number;
  discount_cents: number;
  amount_cents: number;
  charge_count: number;
  total_units?: string;
  unit?: string;
  charge_receipt_ids: string[];
};

type LineItemClaim = {
  id: string;
  version?: number;
  title: string;
  description?: string;
  quantity: number;
  applies_to_id?: string;
  price:
    | {type: 'fixed'; amount_cents: number}
    | {type: 'variable'; billing_terms: string; expected_cents?: number; rate?: UnitRateClaim; open?: {max_cents_per_charge: number}}
    | {type: 'recurring'; amount_cents: number; frequency: string; expected_cents?: number}
    | {type: 'discount'; amount_cents: number};
};

type PendingReauthorizationRecord = {
  reauthorizationId: string;
  requestedBudgetCents: number;
  expectedTotalCents: number;
  pendingLineExpectedCents: Map<string, number>;
  reason?: string;
  approvalUrl: string;
};

type SessionRecord = {
  checkoutId: string;
  status: CheckoutSessionStatus;
  cartMandateJws: string;
  cartHash: string;
  merchant: string;
  lineItems: LineItemClaim[];
  variableLineExpectedCents: Map<string, number>;
  expectedTotalCents: number;
  description?: string;
  budgetCents: number;
  heldCents: number;
  accruedCents: number;
  capturedCents: number;
  currency: string;
  approvalUrl: string;
  checkoutUrl: string;
  acceptedWallets: string[];
  rejectionReceiptJws?: string;
  revoked?: boolean;
  buyerId?: string;
  paymentMandateId?: string;
  paymentId?: string;
  paymentMandateJws?: string;
  paymentReceiptJws?: string;
  settlementReceiptJws?: string;
  mandateExpSec?: number;
  lastReauthorizedMandateId?: string;
  pendingReauthorization?: PendingReauthorizationRecord;
  charges: Map<string, string>;
  billedLineItems: Set<string>;
  billedByLineItem: Map<string, number>;
  unattachedBilledCents: number;
  discountAppliedByLineItem: Map<string, number>;
  subscriptions: Map<string, {lineItemId: string; status: SubscriptionStatus; paidThroughMs: number; idempotencyKey: string}>;
  closedOrderId?: string;
  committedProofHash?: string;
};

type DisputeRecord = {
  checkoutId: string;
  committedProofHash?: string;
  receipts: Map<string, ReturnType<typeof create<typeof DisputeEvidenceReceiptSchema>>>;
};

const refuse = (code: RefusalCode, message: string) => ({outcome: {case: 'refusal' as const, value: {code, message}}});

const WALLET_SESSION = createContextKey<SessionRecord | null>(null);

const FREQ_TO_PROTO: Record<string, RecurrenceFrequency> = {
  DAILY: RecurrenceFrequency.DAILY,
  WEEKLY: RecurrenceFrequency.WEEKLY,
  BIWEEKLY: RecurrenceFrequency.BIWEEKLY,
  MONTHLY: RecurrenceFrequency.MONTHLY,
  QUARTERLY: RecurrenceFrequency.QUARTERLY,
  ANNUALLY: RecurrenceFrequency.ANNUALLY,
};

const DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.(\d{1,9}))?$/;

function parsePositiveDecimal(value: unknown): {digits: bigint; scale: number} | null {
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) return null;
  const [intPart, rawFrac = ''] = value.split('.');
  const fracPart = rawFrac.replace(/0+$/, '');
  const digits = BigInt(`${intPart}${fracPart}`);
  return digits > 0n ? {digits, scale: fracPart.length} : null;
}

function isUnitName(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64 && value.trim() === value;
}

function rateBounds(quantity: string, rate: UnitRateClaim): {floorCents: number; ceilCents: number; defaultCents: number} | null {
  const q = parsePositiveDecimal(quantity);
  if (!q) return null;
  const num = q.digits * BigInt(rate.unit_price_cents);
  const den = 10n ** BigInt(q.scale) * BigInt(rate.per_units ?? 1);
  const floor = num / den;
  const ceil = (num + den - 1n) / den;
  const rounded = (2n * num + den) / (2n * den);
  if (ceil > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return {floorCents: Number(floor), ceilCents: Number(ceil), defaultCents: Math.max(1, Number(rounded))};
}

function expectedCentsOfLine(raw: unknown): {line: LineItemClaim; expected: number} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const line = raw as LineItemClaim;
  if (
    typeof line.id !== 'string' ||
    line.id.trim() === '' ||
    typeof line.title !== 'string' ||
    line.title.trim() === '' ||
    !Number.isSafeInteger(line.quantity) ||
    line.quantity < 1 ||
    !line.price ||
    typeof line.price !== 'object'
  ) {
    return null;
  }
  const p = line.price;
  if (p.type === 'fixed') {
    if (!Number.isSafeInteger(p.amount_cents) || p.amount_cents < 0 || line.applies_to_id !== undefined) return null;
    return {line, expected: p.amount_cents};
  }
  if (p.type === 'variable') {
    if (typeof p.billing_terms !== 'string' || p.billing_terms.trim() === '' || line.applies_to_id !== undefined) return null;
    if (p.expected_cents !== undefined && (!Number.isSafeInteger(p.expected_cents) || p.expected_cents < 0)) return null;
    if (p.rate !== undefined) {
      if (
        typeof p.rate !== 'object' ||
        p.rate === null ||
        !isUnitName(p.rate.unit) ||
        !Number.isSafeInteger(p.rate.unit_price_cents) ||
        p.rate.unit_price_cents < 1 ||
        (p.rate.per_units !== undefined && (!Number.isSafeInteger(p.rate.per_units) || p.rate.per_units < 1))
      ) {
        return null;
      }
    }
    if (p.rate?.estimated_units !== undefined && !parsePositiveDecimal(p.rate.estimated_units)) return null;
    if ((p.rate === undefined) === (p.open === undefined)) return null;
    if (p.open !== undefined && (!Number.isSafeInteger(p.open.max_cents_per_charge) || p.open.max_cents_per_charge < 1)) return null;
    const derived = p.expected_cents ?? (p.rate?.estimated_units ? (rateBounds(p.rate.estimated_units, p.rate)?.defaultCents ?? 0) : 0);
    return {line, expected: derived};
  }
  if (p.type === 'recurring') {
    if (!Number.isSafeInteger(p.amount_cents) || p.amount_cents < 1 || !(p.frequency in FREQ_TO_PROTO)) return null;
    if (p.expected_cents !== undefined && (!Number.isSafeInteger(p.expected_cents) || p.expected_cents < 0)) return null;
    if (line.applies_to_id !== undefined) return null;
    return {line, expected: p.expected_cents ?? p.amount_cents};
  }
  if (p.type === 'discount') {
    if (!Number.isSafeInteger(p.amount_cents) || p.amount_cents >= 0) return null;
    if (typeof line.applies_to_id !== 'string' || line.applies_to_id.trim() === '' || line.applies_to_id.trim() === line.id) {
      return null;
    }
    return {line, expected: p.amount_cents};
  }
  return null;
}

function discountCentsFor(lineItems: readonly LineItemClaim[], lineItemId: string): number {
  let sum = 0;
  for (const line of lineItems) {
    if (line.price.type === 'discount' && line.applies_to_id === lineItemId) {
      sum += line.price.amount_cents;
    }
  }
  return sum;
}

type VerifiedCartClaims =
  | {
      ok: true;
      cartHash: string;
      merchant: string;
      lineItems: LineItemClaim[];
      budgetCents: number;
      expectedTotalCents: number;
      description?: string;
      currency: string;
      acceptedWallets: string[];
    }
  | {ok: false; code: RefusalCode; message: string};

function verifyCartMandateClaims(claims: JWTPayload, expectedCheckoutId: string): VerifiedCartClaims {
  if (claims.checkout_id !== expectedCheckoutId || typeof claims.iss !== 'string' || claims.iss.trim() === '' || typeof claims.sub !== 'string' || claims.sub.trim() === '') {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws claims do not match checkout_id'};
  }
  if (claims.currency !== 'USD') {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws currency must be USD'};
  }
  const toolCall = claims.tool_call as {tool_name?: unknown; args_hash?: unknown; contract_hash?: unknown} | undefined;
  if (
    !toolCall ||
    typeof toolCall !== 'object' ||
    typeof toolCall.tool_name !== 'string' ||
    typeof toolCall.args_hash !== 'string' ||
    (toolCall.contract_hash !== undefined && typeof toolCall.contract_hash !== 'string')
  ) {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws tool_call is invalid'};
  }
  const acceptedProcessors = claims.accepted_processors;
  if (!Array.isArray(acceptedProcessors) || acceptedProcessors.length === 0 || acceptedProcessors.some((p) => typeof p !== 'string' || p.trim() === '')) {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws accepted_processors must be a non-empty list'};
  }
  if (!Array.isArray(claims.line_items)) {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws line_items must be an array'};
  }
  const maxTotal = claims.maximum_total_cents;
  if (typeof maxTotal !== 'number' || !Number.isSafeInteger(maxTotal) || maxTotal < 0) {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws maximum_total_cents must be a non-negative integer'};
  }
  const expectedTotal = claims.expected_total_cents !== undefined ? claims.expected_total_cents : maxTotal;
  if (typeof expectedTotal !== 'number' || !Number.isSafeInteger(expectedTotal) || expectedTotal < 0 || expectedTotal > maxTotal) {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws expected_total_cents is invalid'};
  }
  const description = typeof claims.description === 'string' && claims.description.trim() !== '' ? claims.description.trim() : undefined;
  const lineItems: LineItemClaim[] = [];
  let expectedLineTotal = 0;
  for (const raw of claims.line_items) {
    const parsed = expectedCentsOfLine(raw);
    if (!parsed) return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws contains an invalid line item'};
    lineItems.push(parsed.line);
    expectedLineTotal += parsed.expected;
  }
  if (lineItems.length === 0) {
    if (maxTotal < 1) {
      return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws without line_items requires positive budget'};
    }
  } else {
    const nonDiscountTargets = new Map(lineItems.filter((l) => l.price.type !== 'discount').map((l) => [l.id, l]));
    for (const line of lineItems) {
      if (line.price.type === 'discount' && (!line.applies_to_id || !nonDiscountTargets.has(line.applies_to_id))) {
        return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'discount line applies_to_id must name a non-discount line item on the cart'};
      }
    }
    for (const line of nonDiscountTargets.values()) {
      if (line.price.type === 'fixed' && line.price.amount_cents + discountCentsFor(lineItems, line.id) < 0) {
        return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'discounts on fixed line item exceed its price'};
      }
    }
    if (expectedLineTotal < 0 || expectedTotal < expectedLineTotal) {
      return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws expected_total_cents is below line items total'};
    }
  }
  const canonical: Record<string, unknown> = {
    accepted_processors: [...new Set(acceptedProcessors as string[])].sort(),
    checkout_id: expectedCheckoutId,
    currency: 'USD',
    line_items: lineItems,
    maximum_total_cents: maxTotal,
    expected_total_cents: expectedTotal,
    resource: claims.iss,
    session_owner: claims.sub,
    tool_call: {
      args_hash: toolCall.args_hash,
      ...(toolCall.contract_hash !== undefined ? {contract_hash: toolCall.contract_hash} : {}),
      tool_name: toolCall.tool_name,
    },
  };
  if (claims.environment !== undefined) canonical.environment = claims.environment;
  if (description !== undefined) canonical.description = description;
  const acceptedWallets = Array.isArray(claims.accepted_wallets) ? [...new Set(claims.accepted_wallets.filter((w): w is string => typeof w === 'string'))].sort() : [];
  if (acceptedWallets.length > 0) canonical.accepted_wallets = acceptedWallets;
  if (Array.isArray(claims.requested_buyer_fields) && claims.requested_buyer_fields.length > 0) {
    canonical.requested_buyer_fields = [...new Set(claims.requested_buyer_fields as string[])].sort();
  }
  if (claims.extensions && typeof claims.extensions === 'object' && !Array.isArray(claims.extensions) && Object.keys(claims.extensions).length > 0) {
    canonical.extensions = claims.extensions;
  }
  if (Array.isArray(claims.mandate_links) && claims.mandate_links.length > 0) {
    canonical.mandate_links = (claims.mandate_links as Array<{rel: string; targetId: string; targetHash?: string}>).map((l) => ({
      rel: l.rel,
      targetId: l.targetId,
      ...(l.targetHash ? {targetHash: l.targetHash} : {}),
    }));
  }
  const computed = `sha256:${createHash('sha256').update(canonicalJson(canonical)).digest('hex')}`;
  if (claims.cart_hash !== computed) {
    return {ok: false, code: RefusalCode.QUOTE_CHANGED, message: 'cart_mandate_jws cart_hash does not match canonical cart claims'};
  }
  return {
    ok: true,
    cartHash: computed,
    merchant: claims.iss,
    lineItems,
    budgetCents: maxTotal,
    expectedTotalCents: expectedTotal,
    ...(description !== undefined ? {description} : {}),
    currency: 'USD',
    acceptedWallets,
  };
}

async function verifyOrDecode(jws: string, key: JoseCryptoKey | JoseKeyObject | undefined): Promise<JWTPayload> {
  const compact = jws.split('~')[0]!;
  if (key) {
    const verified = await jwtVerify(compact, key);
    return verified.payload;
  }
  return decodeJwt(compact);
}

function toProtoPrice(price: LineItemClaim['price']) {
  if (price.type === 'fixed') return {type: {case: 'fixed' as const, value: {amountCents: BigInt(price.amount_cents)}}};
  if (price.type === 'discount') return {type: {case: 'discount' as const, value: {amountCents: BigInt(price.amount_cents)}}};
  if (price.type === 'variable') {
    const kind = price.rate
      ? {
          case: 'rate' as const,
          value: {
            unit: price.rate.unit,
            unitPriceCents: BigInt(price.rate.unit_price_cents),
            ...(price.rate.per_units !== undefined ? {perUnits: BigInt(price.rate.per_units)} : {}),
            ...(price.rate.estimated_units !== undefined ? {estimatedUnits: price.rate.estimated_units} : {}),
          },
        }
      : {case: 'open' as const, value: {maxCentsPerCharge: BigInt(price.open!.max_cents_per_charge)}};
    return {
      type: {
        case: 'variable' as const,
        value: {
          billingTerms: price.billing_terms,
          ...(price.expected_cents !== undefined ? {expectedCents: BigInt(price.expected_cents)} : {}),
          kind,
        },
      },
    };
  }
  return {
    type: {
      case: 'recurring' as const,
      value: {
        amountCents: BigInt(price.amount_cents),
        frequency: FREQ_TO_PROTO[price.frequency] ?? RecurrenceFrequency.MONTHLY,
        ...(price.expected_cents !== undefined ? {expectedCents: BigInt(price.expected_cents)} : {}),
      },
    },
  };
}

function evidenceFromProto(
  proto: {content?: {case: 'text'; value: string} | {case: 'data'; value: Uint8Array} | {case: 'canonicalJson'; value: string} | {case: undefined}} | undefined,
): ProofEvidence | null {
  if (!proto?.content?.case) return null;
  if (proto.content.case === 'text') return proto.content.value;
  if (proto.content.case === 'data') return proto.content.value;
  if (proto.content.case === 'canonicalJson') return JSON.parse(proto.content.value) as ProofEvidence;
  return null;
}

/**
 * Builds a complete, standalone implementation of the three mandate-only processor services (`CheckoutService`,
 * `BillingService`, `DisputeService`) in memory, and serves the wallet `CheckoutService` at the `checkout_url` of each
 * checkout: `<baseUrl>/checkouts/<checkout_id>.<mac>`, a capability URL that no API credential guards.
 * Mount `routes` onto any Connect HTTP server (`@connectrpc/connect-node`, Fetch, Cloudflare Workers), mount individual
 * handler objects on separate processes, or pass `fetch` directly into `runConformance` or `ConnectProcessorClient`.
 */
export async function createCustomProcessor(options: CustomProcessorOptions) {
  const baseUrl = (options.baseUrl ?? 'https://pay.acme-processor.example').replace(/\/+$/, '');
  const processorKey = options.processorKey ?? (await generateProcessorKey('acme-proc-1'));
  const issuer = `${baseUrl}/client`;
  const providerJson = {
    id: 'acme-processor',
    displayName: 'Acme Reference Payment Processor',
    role: 'ROLE_PROCESSOR' as const,
    baseUrl,
    protocol: 'PROTOCOL_CONNECT' as const,
    ...providerAuthJsonOf(options.auth),
    apiVersion: API_VERSION,
    apiVersionHeader: API_VERSION_HEADER,
    keys: {issuer, jwksUrl: `${baseUrl}/.well-known/jwks.json`},
    processor: {
      hostedCheckoutUrl: `${baseUrl}/approve`,
      services: [
        CheckoutService.typeName,
        BillingService.typeName,
        DisputeService.typeName,
      ],
    },
  };

  const sessions = new Map<string, SessionRecord>();
  const urlKey = randomUUID();
  const checkoutMac = (checkoutId: string) => createHmac('sha256', urlKey).update(`mcp-payments-checkout-url\n${checkoutId}`).digest('base64url');
  const checkoutUrlOf = (checkoutId: string) => `${baseUrl}/checkouts/${encodeURIComponent(checkoutId)}.${checkoutMac(checkoutId)}`;
  const openCheckoutToken = (token: string): SessionRecord | null => {
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return null;
    const checkoutId = token.slice(0, dot);
    const mac = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(checkoutMac(checkoutId));
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
    return sessions.get(checkoutId) ?? null;
  };
  const disputes = new Map<string, DisputeRecord>();
  const acceptedKeys = new Map<string, {checkoutId: string; paymentMandateId: string; paymentId: string; paymentReceiptJws: string}>();

  const toSessionProto = (s: SessionRecord) =>
    create(CheckoutSessionSchema, {
      checkoutId: s.checkoutId,
      status: s.status,
      amountCents: BigInt(s.accruedCents),
      currency: s.currency,
      chargeCount: s.charges.size,
      approvalUrl: s.approvalUrl,
      checkoutUrl: s.checkoutUrl,
      ...(s.rejectionReceiptJws ? {rejectionReceiptJws: s.rejectionReceiptJws} : {}),
      ...(s.buyerId ? {buyerId: s.buyerId} : {}),
      ...(s.paymentMandateJws ? {paymentMandateJws: s.paymentMandateJws} : {}),
      ...(s.paymentReceiptJws ? {paymentReceiptJws: s.paymentReceiptJws} : {}),
      subscriptions: [...s.subscriptions.values()].map((sub) =>
        create(SessionSubscriptionSchema, {
          lineItemId: sub.lineItemId,
          status: sub.status,
          paidThrough: timestampFromMs(sub.paidThroughMs),
        }),
      ),
    });

  const authSummary = (s: SessionRecord) => ({
    budgetCents: BigInt(s.budgetCents),
    recordedCents: BigInt(s.accruedCents),
    remainingCents: BigInt(Math.max(0, s.budgetCents - s.accruedCents)),
    capturedCents: BigInt(s.capturedCents),
    expectedTotalCents: BigInt(s.expectedTotalCents),
    expiresAt: timestampFromMs((s.mandateExpSec ?? Math.floor(Date.now() / 1000) + 900) * 1000),
  });

  const processorSessionHandlers: ServiceImpl<typeof CheckoutService> = {
    async createCheckout(req) {
      if (!req.checkoutId || !req.cartMandateJws) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id and cart_mandate_jws are required');
      let claims: JWTPayload;
      try {
        claims = await verifyOrDecode(req.cartMandateJws, options.merchantPublicKey);
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.INVALID_REQUEST, 'cart_mandate_jws failed verification');
      }
      const verified = verifyCartMandateClaims(claims, req.checkoutId);
      if (!verified.ok) return refuse(verified.code, verified.message);
      const existing = sessions.get(req.checkoutId);
      if (existing) {
        if (existing.cartHash === verified.cartHash) {
          return {outcome: {case: 'session', value: toSessionProto(existing)}};
        }
        return refuse(RefusalCode.QUOTE_FROZEN, `checkout "${req.checkoutId}" is already bound to another cart`);
      }
      const record: SessionRecord = {
        checkoutId: req.checkoutId,
        status: CheckoutSessionStatus.AWAITING_APPROVAL,
        cartMandateJws: req.cartMandateJws,
        cartHash: verified.cartHash,
        merchant: verified.merchant,
        lineItems: verified.lineItems,
        variableLineExpectedCents: new Map(),
        expectedTotalCents: verified.expectedTotalCents,
        ...(verified.description !== undefined ? {description: verified.description} : {}),
        budgetCents: verified.budgetCents,
        heldCents: 0,
        accruedCents: 0,
        capturedCents: 0,
        currency: verified.currency,
        approvalUrl: `${baseUrl}/approve?checkout_url=${encodeURIComponent(checkoutUrlOf(req.checkoutId))}`,
        checkoutUrl: checkoutUrlOf(req.checkoutId),
        acceptedWallets: verified.acceptedWallets,
        charges: new Map(),
        billedLineItems: new Set(),
        billedByLineItem: new Map(),
        unattachedBilledCents: 0,
        discountAppliedByLineItem: new Map(),
        subscriptions: new Map(),
      };
      sessions.set(req.checkoutId, record);
      return {outcome: {case: 'session', value: toSessionProto(record)}};
    },

    async getCheckout(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      return {outcome: {case: 'read', value: {session: s ? toSessionProto(s) : undefined}}};
    },

    async closeCheckout(req) {
      if (!req.checkoutId || !req.orderId || !req.orderConfirmationJws) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id, order_id, and order_confirmation_jws are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, `unknown session "${req.checkoutId}"`);
      if (s.status === CheckoutSessionStatus.CANCELLED) return refuse(RefusalCode.CHECKOUT_CLOSED, 'session is cancelled');
      if (s.closedOrderId !== undefined && s.closedOrderId !== req.orderId) {
        return refuse(RefusalCode.APPROVAL_REPLAYED, `session "${req.checkoutId}" is already closed as order "${s.closedOrderId}"`);
      }
      let orderClaims: JWTPayload;
      try {
        orderClaims = await verifyOrDecode(req.orderConfirmationJws, options.merchantPublicKey);
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.INVALID_REQUEST, 'order_confirmation_jws failed verification');
      }
      if (orderClaims.checkout_id !== req.checkoutId || orderClaims.order_id !== req.orderId) {
        return refuse(RefusalCode.INVALID_REQUEST, 'order_confirmation_jws does not match request');
      }
      if (orderClaims.cart_hash !== s.cartHash) {
        return refuse(RefusalCode.QUOTE_CHANGED, 'order_confirmation_jws cart_hash does not match quote');
      }
      const hasRollup =
        orderClaims.final_total_cents !== undefined ||
        orderClaims.line_totals !== undefined ||
        orderClaims.charges_hash !== undefined;
      if (hasRollup) {
        const finalTotal = orderClaims.final_total_cents;
        const lineTotals = orderClaims.line_totals as OrderLineTotalClaim[] | undefined;
        const chargesHash = orderClaims.charges_hash;
        if (
          typeof finalTotal !== 'number' ||
          !Number.isSafeInteger(finalTotal) ||
          finalTotal < 0 ||
          !Array.isArray(lineTotals) ||
          typeof chargesHash !== 'string'
        ) {
          return refuse(RefusalCode.INVALID_REQUEST, 'order_confirmation_jws settlement rollup is invalid');
        }
        const computedHash = `sha256:${createHash('sha256').update(canonicalJson({final_total_cents: finalTotal, line_totals: lineTotals})).digest('hex')}`;
        if (chargesHash !== computedHash) {
          return refuse(RefusalCode.INVALID_REQUEST, 'order_confirmation_jws charges_hash mismatch');
        }
        const sum = lineTotals.reduce((acc, l) => acc + l.amount_cents, 0);
        if (sum !== finalTotal) {
          return refuse(RefusalCode.INVALID_REQUEST, 'order_confirmation_jws final_total_cents does not match line_totals');
        }
        for (const lt of lineTotals) {
          if (lt.line_item_id === undefined) {
            if (s.lineItems.length > 0) {
              return refuse(RefusalCode.CHARGE_INVALID, 'order line without line_item_id is only allowed on budget-only checkouts');
            }
            if (lt.amount_cents > s.unattachedBilledCents) {
              return refuse(RefusalCode.CHARGE_INVALID, `unattached order total (${lt.amount_cents}) exceeds recorded charges (${s.unattachedBilledCents})`);
            }
            continue;
          }
          const cartLine = s.lineItems.find((p) => p.id === lt.line_item_id);
          if (!cartLine || cartLine.price.type === 'discount') {
            return refuse(RefusalCode.CHARGE_INVALID, `order line "${lt.line_item_id}" is not a billable line item on the cart`);
          }
          if (cartLine.price.type === 'variable') {
            const actual = s.billedByLineItem.get(lt.line_item_id) ?? 0;
            if (lt.amount_cents > actual) {
              return refuse(RefusalCode.CHARGE_INVALID, `order line "${lt.line_item_id}" total (${lt.amount_cents}) exceeds recorded charges (${actual})`);
            }
          } else if (cartLine.price.type === 'fixed') {
            const expected = s.billedLineItems.has(lt.line_item_id)
              ? (s.billedByLineItem.get(lt.line_item_id) ?? 0)
              : Math.max(0, cartLine.price.amount_cents + discountCentsFor(s.lineItems, lt.line_item_id));
            if (lt.amount_cents !== expected) {
              return refuse(RefusalCode.CHARGE_INVALID, `order line "${lt.line_item_id}" total (${lt.amount_cents}) does not match fixed line amount (${expected})`);
            }
          }
        }
      }
      if (req.deliveryAttestationJws) {
        let deliveryClaims: JWTPayload;
        try {
          deliveryClaims = await verifyOrDecode(req.deliveryAttestationJws, options.merchantPublicKey);
        } catch { // best-effort: a bad input is a refusal, not an error
          return refuse(RefusalCode.INVALID_REQUEST, 'delivery_attestation_jws failed verification');
        }
        if (deliveryClaims.checkout_id !== req.checkoutId || deliveryClaims.order_id !== req.orderId) {
          return refuse(RefusalCode.INVALID_REQUEST, 'delivery_attestation_jws does not match request');
        }
        if (deliveryClaims.cart_hash !== s.cartHash) {
          return refuse(RefusalCode.QUOTE_CHANGED, 'delivery_attestation_jws cart_hash does not match quote');
        }
        if (typeof deliveryClaims.proof_hash === 'string') s.committedProofHash = deliveryClaims.proof_hash;
      } else if (typeof orderClaims.proof_hash === 'string') {
        s.committedProofHash = orderClaims.proof_hash;
      }
      if (s.closedOrderId === undefined) {
        for (const line of s.lineItems) {
          if (line.price.type === 'fixed' && !s.billedLineItems.has(line.id)) {
            const netAmount = Math.max(0, line.price.amount_cents + discountCentsFor(s.lineItems, line.id));
            s.accruedCents += netAmount;
            s.billedByLineItem.set(line.id, (s.billedByLineItem.get(line.id) ?? 0) + netAmount);
            s.billedLineItems.add(line.id);
          }
        }
        s.closedOrderId = req.orderId;
        s.capturedCents = s.accruedCents;
        s.status = CheckoutSessionStatus.CLOSED;
        s.pendingReauthorization = undefined;
        if (s.paymentMandateId && s.paymentId) {
          const nowSec = Math.floor(Date.now() / 1000);
          s.settlementReceiptJws = await new SignJWT({
            vct: 'ap2.payment_receipt.1',
            iss: issuer,
            aud: s.merchant,
            iat: nowSec,
            exp: nowSec + 300,
            payment_mandate_id: s.paymentMandateId,
            payment_id: s.paymentId,
            amount: {value: s.capturedCents, currency: s.currency},
            payment_status: {status: 'funds_settled'},
            payment_method_details: {
              cart_hash: s.cartHash,
              checkout_id: s.checkoutId,
              environment: 'sandbox',
              order_id: req.orderId,
              ...(typeof orderClaims.charges_hash === 'string' ? {charges_hash: orderClaims.charges_hash} : {}),
            },
          })
            .setProtectedHeader({alg: processorKey.alg ?? 'ES256', typ: 'ap2+payment-receipt+jwt', kid: processorKey.kid})
            .sign(processorKey.privateKey);
          s.paymentReceiptJws = s.settlementReceiptJws;
        }
      }
      return {
        outcome: {
          case: 'closed',
          value: {
            settledAmountCents: BigInt(s.capturedCents),
            ...(s.settlementReceiptJws ? {paymentReceiptJws: s.settlementReceiptJws} : {}),
          },
        },
      };
    },

    async cancelCheckout(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      if (s?.closedOrderId) return refuse(RefusalCode.CHECKOUT_CLOSED, 'session is already closed');
      if (s) {
        s.status = CheckoutSessionStatus.CANCELLED;
        s.heldCents = s.capturedCents;
        s.pendingReauthorization = undefined;
      }
      return {outcome: {case: 'cancelled', value: {}}};
    },

    async updateCheckoutReceipt(req) {
      if (!req.checkoutId || !req.deliveryAttestationJws) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id and delivery_attestation_jws are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, `unknown session "${req.checkoutId}"`);
      let claims: JWTPayload;
      try {
        claims = await verifyOrDecode(req.deliveryAttestationJws, options.merchantPublicKey);
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.INVALID_REQUEST, 'delivery_attestation_jws failed verification');
      }
      if (claims.checkout_id !== req.checkoutId) {
        return refuse(RefusalCode.INVALID_REQUEST, 'delivery_attestation_jws does not match checkout_id');
      }
      if (claims.cart_hash !== s.cartHash) {
        return refuse(RefusalCode.QUOTE_CHANGED, 'delivery_attestation_jws cart_hash does not match quote');
      }
      if (typeof claims.proof_hash === 'string') s.committedProofHash = claims.proof_hash;
      return {outcome: {case: 'updated', value: {}}};
    },

    async updateCheckoutPricing(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, `unknown session "${req.checkoutId}"`);
      if (s.status !== CheckoutSessionStatus.AUTHORIZED) {
        return refuse(RefusalCode.CHECKOUT_CLOSED, `session "${req.checkoutId}" is not authorized`);
      }
      const nextExpectedCents = new Map(s.variableLineExpectedCents);
      let nextExpected = s.expectedTotalCents;
      if (s.lineItems.length === 0) {
        if (req.lineItemPrices.length > 0) {
          return refuse(RefusalCode.CHARGE_INVALID, 'budget-only checkout has no line items to adjust');
        }
        if (req.expectedTotalCents !== undefined) {
          const v = Number(req.expectedTotalCents);
          if (!Number.isSafeInteger(v) || v < 0) {
            return refuse(RefusalCode.CHARGE_INVALID, 'expected_total_cents must be a non-negative integer');
          }
          nextExpected = v;
        }
      } else {
        if (req.expectedTotalCents !== undefined) {
          return refuse(RefusalCode.CHARGE_INVALID, 'checkout declares line items; adjust variable line items via line_item_prices');
        }
        const seen = new Set<string>();
        for (const adj of req.lineItemPrices) {
          const id = adj.lineItemId.trim();
          if (!id) return refuse(RefusalCode.CHARGE_INVALID, 'line_item_id is required');
          if (seen.has(id)) return refuse(RefusalCode.CHARGE_INVALID, `duplicate adjustment for line_item_id "${id}"`);
          seen.add(id);
          const line = s.lineItems.find((l) => l.id === id);
          if (!line) return refuse(RefusalCode.CHARGE_INVALID, `line_item_id "${id}" is not in the signed cart`);
          if (line.price.type !== 'variable') {
            return refuse(RefusalCode.CHARGE_INVALID, `line_item_id "${id}" is ${line.price.type}; only variable line items can be adjusted`);
          }
          if (adj.expectedCents === undefined && adj.estimatedUnits === undefined) {
            return refuse(RefusalCode.CHARGE_INVALID, `adjustment for "${id}" requires expected_cents or estimated_units`);
          }
          let resolved: number;
          if (adj.estimatedUnits !== undefined) {
            if (!line.price.rate) {
              return refuse(RefusalCode.CHARGE_INVALID, `estimated_units on "${id}" requires a metered line item`);
            }
            const bounds = rateBounds(adj.estimatedUnits, line.price.rate);
            if (!bounds) return refuse(RefusalCode.CHARGE_INVALID, `invalid estimated_units for "${id}"`);
            resolved = bounds.defaultCents;
            if (adj.expectedCents !== undefined) {
              const q = Number(adj.expectedCents);
              if (!Number.isSafeInteger(q) || q < 0 || q !== resolved) {
                return refuse(RefusalCode.CHARGE_INVALID, `expected_cents (${q}) does not match rate * estimated_units (${resolved})`);
              }
            }
          } else {
            const q = Number(adj.expectedCents);
            if (!Number.isSafeInteger(q) || q < 0) {
              return refuse(RefusalCode.CHARGE_INVALID, `expected_cents for "${id}" must be a non-negative integer`);
            }
            resolved = q;
          }
          nextExpectedCents.set(id, resolved);
        }
        let total = 0;
        for (const line of s.lineItems) {
          if (line.price.type === 'discount') continue;
          let gross = 0;
          if (line.price.type === 'fixed') gross = line.price.amount_cents;
          else if (line.price.type === 'recurring') gross = line.price.expected_cents ?? line.price.amount_cents;
          else {
            const override = nextExpectedCents.get(line.id);
            if (override !== undefined) gross = override;
            else if (line.price.expected_cents !== undefined) gross = line.price.expected_cents;
            else if (line.price.rate?.estimated_units) {
              gross = rateBounds(line.price.rate.estimated_units, line.price.rate)?.defaultCents ?? 0;
            }
          }
          total += Math.max(0, gross + discountCentsFor(s.lineItems, line.id));
        }
        nextExpected = total;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const explicitBudget = req.requestedBudgetCents !== undefined ? Number(req.requestedBudgetCents) : undefined;
      if (explicitBudget !== undefined && (!Number.isSafeInteger(explicitBudget) || explicitBudget < 1)) {
        return refuse(RefusalCode.INVALID_REQUEST, 'requested_budget_cents must be a positive integer');
      }
      const requiredBudget = Math.max(s.accruedCents, nextExpected, explicitBudget ?? 0);
      const unexpired = s.mandateExpSec === undefined || nowSec < s.mandateExpSec;
      const reauthorizedOnRetry =
        s.lastReauthorizedMandateId !== undefined && s.lastReauthorizedMandateId === s.paymentMandateId;
      if ((!req.forceApproval || reauthorizedOnRetry) && unexpired && requiredBudget <= s.budgetCents) {
        s.variableLineExpectedCents = nextExpectedCents;
        s.expectedTotalCents = nextExpected;
        const desiredHold = Math.max(s.accruedCents, nextExpected);
        s.heldCents = Math.min(s.budgetCents, desiredHold);
        if (reauthorizedOnRetry) s.lastReauthorizedMandateId = undefined;
        return {
          outcome: {
            case: 'updated',
            value: create(CheckoutPricingUpdatedSchema, {
              paymentMandateId: s.paymentMandateId ?? '',
              ...(s.paymentId ? {paymentId: s.paymentId} : {}),
              ...(s.paymentMandateJws ? {paymentMandateJws: s.paymentMandateJws} : {}),
              ...(s.paymentReceiptJws ? {paymentReceiptJws: s.paymentReceiptJws} : {}),
              expectedTotalCents: BigInt(s.expectedTotalCents),
              reauthorized: reauthorizedOnRetry,
              authorization: authSummary(s),
            }),
          },
        };
      }
      const targetBudget = Math.max(requiredBudget, s.budgetCents);
      const reauthorizationId = `reauth_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const approvalUrl = s.approvalUrl;
      s.pendingReauthorization = {
        reauthorizationId,
        requestedBudgetCents: targetBudget,
        expectedTotalCents: nextExpected,
        pendingLineExpectedCents: nextExpectedCents,
        ...(req.reason ? {reason: req.reason} : {}),
        approvalUrl,
      };
      return {
        outcome: {
          case: 'reauthorizationRequired',
          value: create(ReauthorizationRequiredSchema, {
            reauthorizationId,
            approvalUrl,
            checkoutUrl: s.checkoutUrl,
            requestedBudgetCents: BigInt(targetBudget),
            expectedTotalCents: BigInt(nextExpected),
            ...(req.reason ? {reason: req.reason} : {}),
            authorization: authSummary(s),
          }),
        },
      };
    },

    async reverseCheckout(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, `unknown session "${req.checkoutId}"`);
      if (s.status !== CheckoutSessionStatus.CLOSED) {
        return refuse(RefusalCode.CHECKOUT_CLOSED, `session "${req.checkoutId}" is not closed`);
      }
      const amount = req.amountCents !== undefined ? Number(req.amountCents) : s.capturedCents;
      if (!Number.isSafeInteger(amount) || amount < 0 || amount > s.capturedCents) {
        return refuse(RefusalCode.CHARGE_INVALID, 'amount_cents exceeds captured amount');
      }
      return {
        outcome: {
          case: 'reversed',
          value: create(CheckoutReversedSchema, {
            reversalId: `rev_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            status: amount > 0 ? ReversalStatus.REFUNDED : ReversalStatus.REVERSED,
            reversedAmountCents: BigInt(amount),
            ...(s.paymentId ? {paymentId: s.paymentId} : {}),
            ...(req.reason ? {reason: req.reason} : {}),
            reversedAt: timestampFromMs(Date.now()),
            duplicate: false,
          }),
        },
      };
    },
  };

  const processorBillingHandlers: ServiceImpl<typeof BillingService> = {
    async recordCharge(req) {
      if (!req.checkoutId || !req.idempotencyKey || !req.chargeReceiptJws) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id, idempotency_key, and charge_receipt_jws are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, `unknown session "${req.checkoutId}"`);
      if (s.charges.has(req.idempotencyKey)) {
        return {
          outcome: {
            case: 'recorded',
            value: create(ChargeRecordedSchema, {
              duplicate: true,
              chargeReceiptJws: s.charges.get(req.idempotencyKey),
              authorization: authSummary(s),
            }),
          },
        };
      }
      if (s.status !== CheckoutSessionStatus.AUTHORIZED || s.revoked) {
        return refuse(RefusalCode.CHECKOUT_CLOSED, `session "${req.checkoutId}" is not authorized`);
      }
      let amountCents: number;
      let lineItemId: string | undefined;
      let usage: ChargeUsageClaim | undefined;
      let discountCents: number | undefined;
      try {
        const claims = await verifyOrDecode(req.chargeReceiptJws, options.merchantPublicKey);
        if (claims.checkout_id !== req.checkoutId || claims.idempotency_key !== req.idempotencyKey) {
          return refuse(RefusalCode.CHARGE_INVALID, 'charge_receipt_jws does not match request');
        }
        if (claims.line_item_id !== undefined) {
          if (typeof claims.line_item_id !== 'string' || claims.line_item_id.trim() === '') {
            return refuse(RefusalCode.CHARGE_INVALID, 'charge_receipt_jws line_item_id must be non-empty when present');
          }
          lineItemId = claims.line_item_id;
        }
        amountCents = Number(claims.amount_cents ?? 0);
        if (claims.usage !== undefined) {
          const u = claims.usage as Partial<ChargeUsageClaim>;
          if (typeof u !== 'object' || u === null || !parsePositiveDecimal(u.quantity) || !isUnitName(u.unit)) {
            return refuse(RefusalCode.CHARGE_INVALID, 'charge_receipt_jws usage is invalid');
          }
          usage = {quantity: u.quantity!, unit: u.unit};
        }
        if (claims.discount_cents !== undefined) {
          if (typeof claims.discount_cents !== 'number' || !Number.isSafeInteger(claims.discount_cents) || claims.discount_cents >= 0) {
            return refuse(RefusalCode.CHARGE_INVALID, 'charge_receipt_jws discount_cents must be a negative integer');
          }
          discountCents = claims.discount_cents;
        }
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.CHARGE_INVALID, 'charge_receipt_jws failed verification');
      }
      if (s.lineItems.length === 0) {
        if (lineItemId !== undefined) {
          return refuse(RefusalCode.CHARGE_INVALID, `line item "${lineItemId}" is not on the signed cart`);
        }
        if (discountCents !== undefined) {
          return refuse(RefusalCode.CHARGE_INVALID, 'budget-only checkout has no line item discounts');
        }
        if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
          return refuse(RefusalCode.CHARGE_INVALID, 'budget-only charge requires positive integer amount_cents');
        }
      } else {
        if (!lineItemId) {
          return refuse(RefusalCode.CHARGE_INVALID, 'charge_receipt_jws line_item_id is required when cart declares line items');
        }
        const line = s.lineItems.find((p) => p.id === lineItemId);
        if (!line) {
          return refuse(RefusalCode.CHARGE_INVALID, `line item "${lineItemId}" is not on the signed cart`);
        }
        if (line.price.type === 'discount') {
          return refuse(RefusalCode.CHARGE_INVALID, `line item "${lineItemId}" is a discount and applies to its target line item`);
        }
        if (line.price.type === 'recurring') {
          return refuse(RefusalCode.CHARGE_INVALID, `line item "${lineItemId}" is recurring and bills through its subscription`);
        }
        const lineDiscount = discountCentsFor(s.lineItems, lineItemId);
        if (line.price.type === 'fixed') {
          const netAmount = line.price.amount_cents + lineDiscount;
          if (netAmount < 0 || amountCents !== netAmount) {
            return refuse(RefusalCode.CHARGE_INVALID, `fixed line item "${lineItemId}" bills exactly ${netAmount} cents`);
          }
          if (discountCents !== undefined && discountCents !== lineDiscount) {
            return refuse(RefusalCode.CHARGE_INVALID, `fixed line item "${lineItemId}" discount_cents mismatch`);
          }
          if (s.billedLineItems.has(lineItemId)) {
            return refuse(RefusalCode.CHARGE_INVALID, `fixed line item "${lineItemId}" is already billed`);
          }
        } else {
          const priorDiscount = s.discountAppliedByLineItem.get(lineItemId) ?? 0;
          const remainingDiscount = Math.min(0, lineDiscount - priorDiscount);
          if (line.price.rate) {
            if (!usage || usage.unit !== line.price.rate.unit) {
              return refuse(RefusalCode.CHARGE_INVALID, `metered line item "${lineItemId}" requires usage in unit "${line.price.rate.unit}"`);
            }
            const bounds = rateBounds(usage.quantity, line.price.rate);
            if (!bounds) {
              return refuse(RefusalCode.CHARGE_INVALID, `invalid usage quantity for line item "${lineItemId}"`);
            }
            const applied = remainingDiscount < 0 ? -Math.min(bounds.defaultCents, -remainingDiscount) : 0;
            if (amountCents !== bounds.defaultCents + applied || (discountCents ?? 0) !== applied) {
              return refuse(RefusalCode.CHARGE_INVALID, `metered line item "${lineItemId}" amount_cents is not the rate result`);
            }
          } else {
            if (discountCents !== undefined) {
              if (lineDiscount === 0 || discountCents < remainingDiscount) {
                return refuse(RefusalCode.CHARGE_INVALID, `discount_cents exceeds remaining cart discount for line item "${lineItemId}"`);
              }
            }
            if (!Number.isSafeInteger(amountCents) || (discountCents !== undefined ? amountCents < 0 : amountCents <= 0)) {
              return refuse(RefusalCode.CHARGE_INVALID, `variable line item "${lineItemId}" requires a valid integer amount_cents`);
            }
            if (amountCents - (discountCents ?? 0) > line.price.open!.max_cents_per_charge) {
              return refuse(RefusalCode.CHARGE_INVALID, `variable line item "${lineItemId}" bills at most ${line.price.open!.max_cents_per_charge} cents per charge`);
            }
          }
        }
      }
      if (s.accruedCents + amountCents > s.budgetCents) {
        const reauthorizationId = `reauth_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const approvalUrl = s.approvalUrl;
        const needed = s.accruedCents + amountCents;
        s.pendingReauthorization = {
          reauthorizationId,
          requestedBudgetCents: needed,
          expectedTotalCents: Math.max(s.expectedTotalCents, needed),
          pendingLineExpectedCents: new Map(s.variableLineExpectedCents),
          approvalUrl,
        };
        return {
          outcome: {
            case: 'reauthorizationRequired',
            value: create(ReauthorizationRequiredSchema, {
              reauthorizationId,
              approvalUrl,
              checkoutUrl: s.checkoutUrl,
              requestedBudgetCents: BigInt(needed),
              authorization: authSummary(s),
            }),
          },
        };
      }
      s.accruedCents += amountCents;
      s.charges.set(req.idempotencyKey, req.chargeReceiptJws);
      if (lineItemId !== undefined) {
        s.billedLineItems.add(lineItemId);
        s.billedByLineItem.set(lineItemId, (s.billedByLineItem.get(lineItemId) ?? 0) + amountCents);
        if (discountCents !== undefined) {
          s.discountAppliedByLineItem.set(lineItemId, (s.discountAppliedByLineItem.get(lineItemId) ?? 0) + discountCents);
        }
      } else {
        s.unattachedBilledCents += amountCents;
      }
      return {
        outcome: {
          case: 'recorded',
          value: create(ChargeRecordedSchema, {
            duplicate: false,
            chargeReceiptJws: req.chargeReceiptJws,
            authorization: authSummary(s),
          }),
        },
      };
    },

    async emitSubscription(req) {
      if (!req.checkoutId || !req.lineItemId || !req.idempotencyKey) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id, line_item_id, and idempotency_key are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, `unknown session "${req.checkoutId}"`);
      const existing = s.subscriptions.get(req.lineItemId);
      if (existing?.idempotencyKey === req.idempotencyKey) {
        return {
          outcome: {
            case: 'recorded',
            value: create(SubscriptionRecordedSchema, {
              duplicate: true,
              subscription: create(SessionSubscriptionSchema, {
                lineItemId: existing.lineItemId,
                status: existing.status,
                paidThrough: timestampFromMs(existing.paidThroughMs),
              }),
              authorization: authSummary(s),
            }),
          },
        };
      }
      if (s.status !== CheckoutSessionStatus.AUTHORIZED) {
        return refuse(RefusalCode.CHECKOUT_CLOSED, `session "${req.checkoutId}" is not authorized`);
      }
      const line = s.lineItems.find((p) => p.id === req.lineItemId);
      if (!line || line.price.type !== 'recurring') {
        return refuse(RefusalCode.CHARGE_INVALID, `line item "${req.lineItemId}" is not recurring`);
      }
      if (s.accruedCents + line.price.amount_cents > s.budgetCents) {
        const reauthorizationId = `reauth_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const approvalUrl = s.approvalUrl;
        const needed = s.accruedCents + line.price.amount_cents;
        s.pendingReauthorization = {
          reauthorizationId,
          requestedBudgetCents: needed,
          expectedTotalCents: Math.max(s.expectedTotalCents, needed),
          pendingLineExpectedCents: new Map(s.variableLineExpectedCents),
          approvalUrl,
        };
        return {
          outcome: {
            case: 'reauthorizationRequired',
            value: create(ReauthorizationRequiredSchema, {
              reauthorizationId,
              approvalUrl,
              checkoutUrl: s.checkoutUrl,
              requestedBudgetCents: BigInt(needed),
              authorization: authSummary(s),
            }),
          },
        };
      }
      s.accruedCents += line.price.amount_cents;
      const sub = {
        lineItemId: req.lineItemId,
        status: SubscriptionStatus.ACTIVE,
        paidThroughMs: Date.now() + 30 * 86_400_000,
        idempotencyKey: req.idempotencyKey,
      };
      s.subscriptions.set(req.lineItemId, sub);
      return {
        outcome: {
          case: 'recorded',
          value: create(SubscriptionRecordedSchema, {
            duplicate: false,
            subscription: create(SessionSubscriptionSchema, {
              lineItemId: sub.lineItemId,
              status: sub.status,
              paidThrough: timestampFromMs(sub.paidThroughMs),
            }),
            authorization: authSummary(s),
          }),
        },
      };
    },

    async cancelSubscription(req) {
      if (!req.checkoutId || !req.lineItemId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id and line_item_id are required');
      const sub = sessions.get(req.checkoutId)?.subscriptions.get(req.lineItemId);
      if (sub) sub.status = SubscriptionStatus.CANCELLED;
      return {outcome: {case: 'cancelled', value: {}}};
    },
  };

  const processorDisputeHandlers: ServiceImpl<typeof DisputeService> = {
    async submitDisputeEvidence(req) {
      if (!req.disputeId || !req.summary) return refuse(RefusalCode.INVALID_REQUEST, 'dispute_id and summary are required');
      const evidence = evidenceFromProto(req.evidence);
      if (evidence === null) return refuse(RefusalCode.INVALID_REQUEST, 'evidence is required');
      const dispute = disputes.get(req.disputeId);
      if (!dispute) return refuse(RefusalCode.NOT_FOUND, `unknown dispute "${req.disputeId}"`);
      if (req.idempotencyKey && dispute.receipts.has(req.idempotencyKey)) {
        return {outcome: {case: 'receipt', value: dispute.receipts.get(req.idempotencyKey)!}};
      }
      const submittedProofHash = hashProofEvidence(evidence);
      const attributionStatus =
        dispute.committedProofHash === undefined
          ? AttributionStatus.UNVERIFIED
          : dispute.committedProofHash === submittedProofHash
            ? AttributionStatus.VERIFIED
            : AttributionStatus.MISMATCH;
      const receipt = create(DisputeEvidenceReceiptSchema, {
        disputeId: req.disputeId,
        status: DisputeEvidenceStatus.SUBMITTED,
        attributionStatus,
        submittedProofHash,
        ...(dispute.committedProofHash ? {committedProofHash: dispute.committedProofHash} : {}),
        receivedAt: timestampFromMs(Date.now()),
      });
      if (req.idempotencyKey) dispute.receipts.set(req.idempotencyKey, receipt);
      return {outcome: {case: 'receipt', value: receipt}};
    },

    async acceptDispute(req) {
      if (!req.disputeId) return refuse(RefusalCode.INVALID_REQUEST, 'dispute_id is required');
      const dispute = disputes.get(req.disputeId);
      if (!dispute) return refuse(RefusalCode.NOT_FOUND, `unknown dispute "${req.disputeId}"`);
      const receipt = create(DisputeEvidenceReceiptSchema, {
        disputeId: req.disputeId,
        status: DisputeEvidenceStatus.ACCEPTED,
        attributionStatus: AttributionStatus.UNVERIFIED,
        ...(dispute.committedProofHash ? {committedProofHash: dispute.committedProofHash} : {}),
        receivedAt: timestampFromMs(Date.now()),
      });
      return {outcome: {case: 'receipt', value: receipt}};
    },
  };

  const openSession = (ctx: HandlerContext, readDeclined = false): SessionRecord => {
    const s = ctx.values.get(WALLET_SESSION);
    const open = s && (s.status === CheckoutSessionStatus.AWAITING_APPROVAL || s.status === CheckoutSessionStatus.AUTHORIZED || (readDeclined && s.status === CheckoutSessionStatus.DECLINED));
    if (!s || !open || s.revoked) throw new ConnectError('checkout not found', Code.NotFound);
    return s;
  };

  const signRejection = (s: SessionRecord, reason: string | undefined, reauthorizationId: string | undefined) => {
    const nowSec = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: s.merchant,
      jti: `prj_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      iat: nowSec,
      exp: nowSec + 3600,
      checkout_id: s.checkoutId,
      cart_hash: s.cartHash,
      environment: 'sandbox',
      ...(reason ? {reason} : {}),
      ...(reauthorizationId ? {reauthorization_id: reauthorizationId, payment_mandate_id: s.paymentMandateId} : {}),
    })
      .setProtectedHeader({alg: processorKey.alg ?? 'ES256', typ: 'mcp-payments+rejection-receipt+jwt', kid: processorKey.kid})
      .sign(processorKey.privateKey);
  };

  const walletCheckoutHandlers: ServiceImpl<typeof WalletCheckoutService> = {
    async getCheckout(_req, ctx) {
      const s = openSession(ctx);
      const cart = decodeJwt(s.cartMandateJws);
      const pending = s.pendingReauthorization;
      return {
        outcome: {
          case: 'checkout',
          value: create(WalletCheckoutSchema, {
            checkoutId: s.checkoutId,
            status: pending ? WalletCheckoutStatus.TOP_UP_REQUESTED : s.status === CheckoutSessionStatus.AUTHORIZED ? WalletCheckoutStatus.AUTHORIZED : WalletCheckoutStatus.AWAITING_APPROVAL,
            merchant: {resource: s.merchant},
            cartMandateJws: s.cartMandateJws,
            cartMandate: cart as JsonObject,
            cartHash: s.cartHash,
            lineItems: s.lineItems.map((p) => ({
              id: p.id,
              version: p.version ?? 1,
              title: p.title,
              ...(p.description ? {description: p.description} : {}),
              quantity: p.quantity,
              price: toProtoPrice(p.price),
              ...(p.applies_to_id ? {appliesToId: p.applies_to_id} : {}),
            })),
            maximumTotalCents: BigInt(s.budgetCents),
            expectedTotalCents: BigInt(s.expectedTotalCents),
            currency: s.currency,
            ...(s.description !== undefined ? {description: s.description} : {}),
            ...(typeof cart.exp === 'number' ? {expiresAt: timestampFromMs(cart.exp * 1000)} : {}),
            acceptedWallets: s.acceptedWallets,
            ...(pending
              ? {
                  topUp: {
                    reauthorizationId: pending.reauthorizationId,
                    currentBudgetCents: BigInt(s.budgetCents),
                    recordedCents: BigInt(s.accruedCents),
                    requestedBudgetCents: BigInt(pending.requestedBudgetCents),
                    ...(pending.reason ? {reason: pending.reason} : {}),
                  },
                }
              : {}),
            processor: issuer,
            environment: 'sandbox',
          }),
        },
      };
    },

    async submitApproval(req, ctx) {
      const s = openSession(ctx);
      if (!req.paymentMandateJws || !req.instrument?.instrument.case) {
        return refuse(RefusalCode.INVALID_REQUEST, 'payment_mandate_jws and instrument are required');
      }
      if (req.idempotencyKey) {
        const repeat = acceptedKeys.get(`${s.checkoutId}\n${req.idempotencyKey}`);
        if (repeat) return {outcome: {case: 'approved', value: repeat}};
      }
      const isReauth = s.status === CheckoutSessionStatus.AUTHORIZED;
      if (isReauth && (!s.pendingReauthorization || req.reauthorizationId !== s.pendingReauthorization.reauthorizationId)) {
        return refuse(RefusalCode.INVALID_REQUEST, 'reauthorization_id does not name the pending top-up');
      }
      let claims: JWTPayload;
      try {
        if (s.acceptedWallets.length > 0 && !s.acceptedWallets.includes(String(decodeJwt(req.paymentMandateJws.split('~')[0]!).iss))) {
          return refuse(RefusalCode.WALLET_NOT_ACCEPTED, 'the cart does not accept the wallet that signed the payment mandate');
        }
        claims = await verifyOrDecode(req.paymentMandateJws, options.walletPublicKey);
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, 'payment_mandate_jws failed verification');
      }
      const constraints = claims.constraints as {
        'payment.reference'?: {conditional_transaction_id?: string};
        'payment.budget'?: {max?: number};
        'payment.allowed_payees'?: {allowed?: unknown};
      } | undefined;
      if (claims.checkout_id !== s.checkoutId || typeof claims.jti !== 'string') {
        return refuse(RefusalCode.QUOTE_CHANGED, 'payment_mandate_jws names another checkout');
      }
      if (isReauth && claims.jti === s.paymentMandateId) {
        return refuse(RefusalCode.APPROVAL_REPLAYED, 'a top-up requires a new OpenPaymentMandate jti');
      }
      if (constraints?.['payment.reference']?.conditional_transaction_id !== s.cartHash) {
        return refuse(RefusalCode.QUOTE_CHANGED, 'payment_mandate_jws cart_hash mismatch');
      }
      const allowedPayees = constraints?.['payment.allowed_payees']?.allowed;
      if (allowedPayees !== undefined && (!Array.isArray(allowedPayees) || !allowedPayees.includes(s.merchant))) {
        return refuse(RefusalCode.QUOTE_CHANGED, 'payment_mandate_jws does not allow the cart merchant');
      }
      const paymentId = `pay_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const nowSec = Math.floor(Date.now() / 1000);
      const approvedBudget = typeof constraints?.['payment.budget']?.max === 'number' ? constraints['payment.budget'].max : s.budgetCents;
      if (isReauth && approvedBudget < (s.pendingReauthorization?.requestedBudgetCents ?? s.accruedCents)) {
        return refuse(RefusalCode.INVALID_REQUEST, `replacement mandate budget (${approvedBudget}) is below the requested top-up`);
      }
      s.budgetCents = approvedBudget;
      if (isReauth && s.pendingReauthorization) {
        s.variableLineExpectedCents = new Map(s.pendingReauthorization.pendingLineExpectedCents);
        s.expectedTotalCents = s.pendingReauthorization.expectedTotalCents;
      }
      s.heldCents = Math.min(approvedBudget, Math.max(s.accruedCents, s.expectedTotalCents));
      const paymentReceiptJws = await new SignJWT({
        vct: 'ap2.payment_receipt.1',
        iss: issuer,
        aud: s.merchant,
        iat: nowSec,
        exp: nowSec + 300,
        payment_mandate_id: claims.jti,
        payment_id: paymentId,
        amount: {value: s.heldCents, currency: s.currency},
        payment_status: {status: 'funds_escrowed'},
        payment_method_details: {cart_hash: s.cartHash, checkout_id: s.checkoutId, environment: 'sandbox'},
      })
        .setProtectedHeader({alg: processorKey.alg ?? 'ES256', typ: 'ap2+payment-receipt+jwt', kid: processorKey.kid})
        .sign(processorKey.privateKey);
      if (typeof claims.exp === 'number') s.mandateExpSec = claims.exp;
      s.status = CheckoutSessionStatus.AUTHORIZED;
      s.paymentMandateId = claims.jti;
      if (isReauth) s.lastReauthorizedMandateId = claims.jti;
      s.paymentId = paymentId;
      s.paymentMandateJws = req.paymentMandateJws;
      s.paymentReceiptJws = paymentReceiptJws;
      s.pendingReauthorization = undefined;
      const approved = {checkoutId: s.checkoutId, paymentMandateId: claims.jti, paymentId, paymentReceiptJws, budgetCents: BigInt(approvedBudget)};
      if (req.idempotencyKey) acceptedKeys.set(`${s.checkoutId}\n${req.idempotencyKey}`, approved);
      return {outcome: {case: 'approved', value: approved}};
    },

    async decline(req, ctx) {
      const s = openSession(ctx, true);
      if (s.status === CheckoutSessionStatus.DECLINED && s.rejectionReceiptJws) {
        return {outcome: {case: 'declined', value: {checkoutId: s.checkoutId, rejectionReceiptJws: s.rejectionReceiptJws}}};
      }
      if (s.status === CheckoutSessionStatus.AUTHORIZED) {
        if (!s.pendingReauthorization || req.reauthorizationId !== s.pendingReauthorization.reauthorizationId) {
          return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, 'an authorized checkout declines only its pending top-up');
        }
        const receipt = await signRejection(s, req.reason, s.pendingReauthorization.reauthorizationId);
        s.pendingReauthorization = undefined;
        return {outcome: {case: 'declined', value: {checkoutId: s.checkoutId, rejectionReceiptJws: receipt}}};
      }
      s.rejectionReceiptJws = await signRejection(s, req.reason, undefined);
      s.status = CheckoutSessionStatus.DECLINED;
      return {outcome: {case: 'declined', value: {checkoutId: s.checkoutId, rejectionReceiptJws: s.rejectionReceiptJws}}};
    },

    async revoke(req, ctx) {
      const s = openSession(ctx);
      if (s.status !== CheckoutSessionStatus.AUTHORIZED) return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, 'the checkout has no approved budget to revoke');
      let claims: JWTPayload;
      try {
        claims = await verifyOrDecode(req.revocationJws, options.walletPublicKey);
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.CHECKOUT_NOT_APPROVED, 'revocation_jws failed verification');
      }
      if (claims.checkout_id !== s.checkoutId || claims.payment_mandate_id !== s.paymentMandateId) {
        return refuse(RefusalCode.QUOTE_CHANGED, 'the revocation names another checkout or payment mandate');
      }
      s.revoked = true;
      s.budgetCents = s.accruedCents;
      return {outcome: {case: 'revoked', value: {checkoutId: s.checkoutId, recordedCents: BigInt(s.accruedCents)}}};
    },
  };

  const guard: Interceptor = (next) => async (req) => {
    if (!(await verifyProcessorAuth(options.auth, req))) {
      throw new ConnectError('missing or invalid credentials', Code.Unauthenticated);
    }
    if (req.header.get(API_VERSION_HEADER) !== API_VERSION) {
      throw new ConnectError(`${API_VERSION_HEADER} must be ${API_VERSION}`, Code.InvalidArgument);
    }
    return next(req);
  };

  const routes = (router: ConnectRouter) => {
    router.service(CheckoutService, processorSessionHandlers);
    router.service(BillingService, processorBillingHandlers);
    router.service(DisputeService, processorDisputeHandlers);
  };
  const router = createConnectRouter({interceptors: [guard]});
  routes(router);
  const handlers = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  const walletRouter = createConnectRouter();
  walletRouter.service(WalletCheckoutService, walletCheckoutHandlers);
  const walletHandlerOf = new Map(walletRouter.handlers.map((h) => [h.requestPath, h]));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const pathname = new URL(req.url).pathname;
    const wallet = /^\/checkouts\/([^/]+)(\/mcp_payments\.wallet\.v1\.CheckoutService\/[A-Za-z]+)$/.exec(pathname);
    if (wallet) {
      const handler = walletHandlerOf.get(wallet[2]!);
      if (!handler) return new Response('not found', {status: 404});
      const session = openCheckoutToken(decodeURIComponent(wallet[1]!));
      return universalServerResponseToFetch(await handler({...universalServerRequestFromFetch(req, {}), contextValues: createContextValues().set(WALLET_SESSION, session)}));
    }
    const handler = handlers.get(pathname);
    return handler ? handler(req) : new Response('not found', {status: 404});
  }) as typeof fetch;

  const openDispute = (checkoutId: string): string => {
    const disputeId = `dsp_${disputes.size + 1}`;
    const committedProofHash = sessions.get(checkoutId)?.committedProofHash;
    disputes.set(disputeId, {checkoutId, ...(committedProofHash ? {committedProofHash} : {}), receipts: new Map()});
    return disputeId;
  };

  return {
    providerJson,
    processorKey,
    guard,
    services: {
      processorSession: processorSessionHandlers,
      processorBilling: processorBillingHandlers,
      processorDispute: processorDisputeHandlers,
      walletCheckout: walletCheckoutHandlers,
    },
    checkoutUrlOf,
    routes,
    fetch: fetchImpl,
    openDispute,
  };
}
