/**
 * @file Standalone reference implementation of the mandate-only payment processor services (`ProcessorSessionService`,
 * `ProcessorBillingService`, `BuyerVaultService`, `ProcessorDisputeService`) and `WalletService` using only
 * `@getonlane/mcp-payments-proto`, `@bufbuild/protobuf`, `@connectrpc/connect`, and `jose`. Zero dependency on the
 * merchant SDK `@getonlane/mcp-payments`, zero catalog state, zero session carts, and zero merchant `customer_id` CRM
 * bindings: every transition crosses the wire as a signed AP2 mandate or charge receipt JWS.
 */

import {createHash, createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {create, toBinary} from '@bufbuild/protobuf';
import {timestampFromMs} from '@bufbuild/protobuf/wkt';
import {Code, ConnectError, createConnectRouter, type ConnectRouter, type Interceptor, type ServiceImpl} from '@connectrpc/connect';
import {createFetchHandler} from '@connectrpc/connect/protocol';
import {SignJWT, decodeJwt, generateKeyPair, jwtVerify, type CryptoKey as JoseCryptoKey, type JWTPayload, type KeyObject as JoseKeyObject} from 'jose';
import {
  ApprovalCheckoutSchema,
  AttributionStatus,
  BuyerVaultService,
  CheckoutSessionSchema,
  CheckoutSessionStatus,
  DisputeEvidenceReceiptSchema,
  DisputeEvidenceStatus,
  ProcessorBillingService,
  ProcessorChargeRecordedSchema,
  ProcessorDisputeService,
  ProcessorReauthorizationRequiredSchema,
  ProcessorSessionService,
  ProcessorSubscriptionRecordedSchema,
  RecurrenceFrequency,
  RefusalCode,
  SavedCardSchema,
  SessionSubscriptionSchema,
  SubscriptionStatus,
  WalletService,
} from '@getonlane/mcp-payments-proto';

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
};

type ChargeUsageClaim = {
  quantity: string;
  unit: string;
  period_start?: string;
  period_end?: string;
};

type OrderLineTotalClaim = {
  product_id: string;
  gross_cents: number;
  discount_cents: number;
  amount_cents: number;
  charge_count: number;
  total_units?: string;
  unit?: string;
  charge_receipt_ids: string[];
};

type CartLineClaim = {
  product_id: string;
  product_version?: number;
  title: string;
  description?: string;
  quantity: number;
  applies_to_product_id?: string;
  price:
    | {type: 'fixed'; amount_cents: number}
    | {type: 'variable'; billing_terms: string; quote_cents?: number; rate?: UnitRateClaim}
    | {type: 'recurring'; amount_cents: number; frequency: string; quote_cents?: number}
    | {type: 'discount'; amount_cents: number};
};

type SessionRecord = {
  checkoutId: string;
  status: CheckoutSessionStatus;
  cartMandateJws: string;
  cartHash: string;
  merchant: string;
  products: CartLineClaim[];
  budgetCents: number;
  accruedCents: number;
  capturedCents: number;
  currency: string;
  approvalUrl: string;
  buyerId?: string;
  paymentMandateId?: string;
  paymentId?: string;
  paymentMandateJws?: string;
  paymentReceiptJws?: string;
  settlementReceiptJws?: string;
  mandateExpSec?: number;
  charges: Map<string, string>;
  billedProducts: Set<string>;
  billedByProduct: Map<string, number>;
  discountAppliedByProduct: Map<string, number>;
  subscriptions: Map<string, {productId: string; status: SubscriptionStatus; paidThroughMs: number; idempotencyKey: string}>;
  closedOrderId?: string;
  committedProofHash?: string;
};

type SavedCardRecord = {
  cardId: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  label?: string;
};

type DisputeRecord = {
  checkoutId: string;
  committedProofHash?: string;
  receipts: Map<string, ReturnType<typeof create<typeof DisputeEvidenceReceiptSchema>>>;
};

const refuse = (code: RefusalCode, message: string) => ({outcome: {case: 'refusal' as const, value: {code, message}}});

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

function rateBounds(quantity: string, rate: UnitRateClaim): {floorCents: number; ceilCents: number} | null {
  const q = parsePositiveDecimal(quantity);
  if (!q) return null;
  const num = q.digits * BigInt(rate.unit_price_cents);
  const den = 10n ** BigInt(q.scale) * BigInt(rate.per_units ?? 1);
  const floor = num / den;
  const ceil = (num + den - 1n) / den;
  if (ceil > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return {floorCents: Number(floor), ceilCents: Number(ceil)};
}

function quotedCentsOfLine(raw: unknown): {line: CartLineClaim; quoted: number} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const line = raw as CartLineClaim;
  if (
    typeof line.product_id !== 'string' ||
    line.product_id.trim() === '' ||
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
    if (!Number.isSafeInteger(p.amount_cents) || p.amount_cents < 0 || line.applies_to_product_id !== undefined) return null;
    return {line, quoted: p.amount_cents};
  }
  if (p.type === 'variable') {
    if (typeof p.billing_terms !== 'string' || p.billing_terms.trim() === '' || line.applies_to_product_id !== undefined) return null;
    if (p.quote_cents !== undefined && (!Number.isSafeInteger(p.quote_cents) || p.quote_cents < 0)) return null;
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
    return {line, quoted: p.quote_cents ?? 0};
  }
  if (p.type === 'recurring') {
    if (!Number.isSafeInteger(p.amount_cents) || p.amount_cents < 1 || !(p.frequency in FREQ_TO_PROTO)) return null;
    if (p.quote_cents !== undefined && (!Number.isSafeInteger(p.quote_cents) || p.quote_cents < 0)) return null;
    if (line.applies_to_product_id !== undefined) return null;
    return {line, quoted: p.quote_cents ?? p.amount_cents};
  }
  if (p.type === 'discount') {
    if (!Number.isSafeInteger(p.amount_cents) || p.amount_cents >= 0) return null;
    if (typeof line.applies_to_product_id !== 'string' || line.applies_to_product_id.trim() === '' || line.applies_to_product_id.trim() === line.product_id) {
      return null;
    }
    return {line, quoted: p.amount_cents};
  }
  return null;
}

function discountCentsFor(products: readonly CartLineClaim[], productId: string): number {
  let sum = 0;
  for (const line of products) {
    if (line.price.type === 'discount' && line.applies_to_product_id === productId) {
      sum += line.price.amount_cents;
    }
  }
  return sum;
}

type VerifiedCartClaims =
  | {ok: true; cartHash: string; merchant: string; products: CartLineClaim[]; budgetCents: number; currency: string}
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
  if (!Array.isArray(claims.products) || claims.products.length === 0) {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws products must be a non-empty list'};
  }
  const products: CartLineClaim[] = [];
  let quotedTotal = 0;
  for (const raw of claims.products) {
    const parsed = quotedCentsOfLine(raw);
    if (!parsed) return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws contains an invalid product line'};
    products.push(parsed.line);
    quotedTotal += parsed.quoted;
  }
  const nonDiscountTargets = new Map(products.filter((l) => l.price.type !== 'discount').map((l) => [l.product_id, l]));
  for (const line of products) {
    if (line.price.type === 'discount' && (!line.applies_to_product_id || !nonDiscountTargets.has(line.applies_to_product_id))) {
      return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'discount line applies_to_product_id must name a non-discount product on the cart'};
    }
  }
  for (const line of nonDiscountTargets.values()) {
    if (line.price.type === 'fixed' && line.price.amount_cents + discountCentsFor(products, line.product_id) < 0) {
      return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'discounts on fixed product exceed its price'};
    }
  }
  const maxTotal = claims.maximum_total_cents;
  if (typeof maxTotal !== 'number' || !Number.isSafeInteger(maxTotal) || maxTotal < 0 || maxTotal !== quotedTotal) {
    return {ok: false, code: RefusalCode.INVALID_REQUEST, message: 'cart_mandate_jws maximum_total_cents does not match cart quoted total'};
  }
  const canonical: Record<string, unknown> = {
    accepted_processors: [...new Set(acceptedProcessors as string[])].sort(),
    checkout_id: expectedCheckoutId,
    currency: 'USD',
    maximum_total_cents: maxTotal,
    products,
    resource: claims.iss,
    session_owner: claims.sub,
    tool_call: {
      args_hash: toolCall.args_hash,
      ...(toolCall.contract_hash !== undefined ? {contract_hash: toolCall.contract_hash} : {}),
      tool_name: toolCall.tool_name,
    },
  };
  if (claims.environment !== undefined) canonical.environment = claims.environment;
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
    return {ok: false, code: RefusalCode.AP2_CART_HASH_MISMATCH, message: 'cart_mandate_jws cart_hash does not match canonical cart claims'};
  }
  return {ok: true, cartHash: computed, merchant: claims.iss, products, budgetCents: maxTotal, currency: 'USD'};
}

async function verifyOrDecode(jws: string, key: JoseCryptoKey | JoseKeyObject | undefined): Promise<JWTPayload> {
  const compact = jws.split('~')[0]!;
  if (key) {
    const verified = await jwtVerify(compact, key);
    return verified.payload;
  }
  return decodeJwt(compact);
}

function toProtoPrice(price: CartLineClaim['price']) {
  if (price.type === 'fixed') return {type: {case: 'fixed' as const, value: {amountCents: BigInt(price.amount_cents)}}};
  if (price.type === 'discount') return {type: {case: 'discount' as const, value: {amountCents: BigInt(price.amount_cents)}}};
  if (price.type === 'variable') {
    const rate = price.rate
      ? {
          unit: price.rate.unit,
          unitPriceCents: BigInt(price.rate.unit_price_cents),
          ...(price.rate.per_units !== undefined ? {perUnits: BigInt(price.rate.per_units)} : {}),
        }
      : undefined;
    return {
      type: {
        case: 'variable' as const,
        value: {
          billingTerms: price.billing_terms,
          ...(price.quote_cents !== undefined ? {quoteCents: BigInt(price.quote_cents)} : {}),
          ...(rate ? {rate} : {}),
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
        ...(price.quote_cents !== undefined ? {quoteCents: BigInt(price.quote_cents)} : {}),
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
 * Builds a complete, standalone implementation of the four mandate-only processor services (`ProcessorSessionService`,
 * `ProcessorBillingService`, `BuyerVaultService`, `ProcessorDisputeService`) and `WalletService` in memory.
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
        ProcessorSessionService.typeName,
        ProcessorBillingService.typeName,
        BuyerVaultService.typeName,
        ProcessorDisputeService.typeName,
        WalletService.typeName,
      ],
    },
  };

  const sessions = new Map<string, SessionRecord>();
  const buyerCards = new Map<string, SavedCardRecord[]>();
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
      ...(s.buyerId ? {buyerId: s.buyerId} : {}),
      ...(s.paymentMandateJws ? {paymentMandateJws: s.paymentMandateJws} : {}),
      ...(s.paymentReceiptJws ? {paymentReceiptJws: s.paymentReceiptJws} : {}),
      subscriptions: [...s.subscriptions.values()].map((sub) =>
        create(SessionSubscriptionSchema, {
          productId: sub.productId,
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
    expiresAt: timestampFromMs((s.mandateExpSec ?? Math.floor(Date.now() / 1000) + 900) * 1000),
  });

  const processorSessionHandlers: ServiceImpl<typeof ProcessorSessionService> = {
    async createSession(req) {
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
        return refuse(RefusalCode.AP2_CART_FROZEN, `checkout "${req.checkoutId}" is already bound to another cart`);
      }
      const record: SessionRecord = {
        checkoutId: req.checkoutId,
        status: CheckoutSessionStatus.AWAITING_APPROVAL,
        cartMandateJws: req.cartMandateJws,
        cartHash: verified.cartHash,
        merchant: verified.merchant,
        products: verified.products,
        budgetCents: verified.budgetCents,
        accruedCents: 0,
        capturedCents: 0,
        currency: verified.currency,
        approvalUrl: `${baseUrl}/approve/${encodeURIComponent(req.checkoutId)}`,
        ...(req.buyerId ? {buyerId: req.buyerId} : {}),
        charges: new Map(),
        billedProducts: new Set(),
        billedByProduct: new Map(),
        discountAppliedByProduct: new Map(),
        subscriptions: new Map(),
      };
      sessions.set(req.checkoutId, record);
      return {outcome: {case: 'session', value: toSessionProto(record)}};
    },

    async getSession(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      return {outcome: {case: 'read', value: {session: s ? toSessionProto(s) : undefined}}};
    },

    async listSessionPaymentMethods(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      const cards = s?.buyerId ? (buyerCards.get(s.buyerId) ?? []) : [];
      return {outcome: {case: 'list', value: {paymentMethods: cards.map((c) => create(SavedCardSchema, c))}}};
    },

    async closeSession(req) {
      if (!req.checkoutId || !req.orderId || !req.orderConfirmationJws) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id, order_id, and order_confirmation_jws are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.AP2_MANDATE_MISSING, `unknown session "${req.checkoutId}"`);
      if (s.status === CheckoutSessionStatus.CANCELLED) return refuse(RefusalCode.AP2_CHECKOUT_CLOSED, 'session is cancelled');
      if (s.closedOrderId !== undefined && s.closedOrderId !== req.orderId) {
        return refuse(RefusalCode.AP2_MANDATE_REPLAYED, `session "${req.checkoutId}" is already closed as order "${s.closedOrderId}"`);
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
        return refuse(RefusalCode.AP2_CART_HASH_MISMATCH, 'order_confirmation_jws cart_hash does not match session cart');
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
          const cartLine = s.products.find((p) => p.product_id === lt.product_id);
          if (!cartLine || cartLine.price.type === 'discount') {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, `order line "${lt.product_id}" is not a billable product on the cart`);
          }
          if (cartLine.price.type === 'variable') {
            const actual = s.billedByProduct.get(lt.product_id) ?? 0;
            if (lt.amount_cents > actual) {
              return refuse(RefusalCode.AP2_CHARGE_INVALID, `order line "${lt.product_id}" total (${lt.amount_cents}) exceeds recorded charges (${actual})`);
            }
          } else if (cartLine.price.type === 'fixed') {
            const expected = s.billedProducts.has(lt.product_id)
              ? (s.billedByProduct.get(lt.product_id) ?? 0)
              : Math.max(0, cartLine.price.amount_cents + discountCentsFor(s.products, lt.product_id));
            if (lt.amount_cents !== expected) {
              return refuse(RefusalCode.AP2_CHARGE_INVALID, `order line "${lt.product_id}" total (${lt.amount_cents}) does not match fixed line amount (${expected})`);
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
          return refuse(RefusalCode.AP2_CART_HASH_MISMATCH, 'delivery_attestation_jws cart_hash does not match session cart');
        }
        if (typeof deliveryClaims.proof_hash === 'string') s.committedProofHash = deliveryClaims.proof_hash;
      } else if (typeof orderClaims.proof_hash === 'string') {
        s.committedProofHash = orderClaims.proof_hash;
      }
      if (s.closedOrderId === undefined) {
        for (const line of s.products) {
          if (line.price.type === 'fixed' && !s.billedProducts.has(line.product_id)) {
            const netAmount = Math.max(0, line.price.amount_cents + discountCentsFor(s.products, line.product_id));
            s.accruedCents += netAmount;
            s.billedByProduct.set(line.product_id, (s.billedByProduct.get(line.product_id) ?? 0) + netAmount);
            s.billedProducts.add(line.product_id);
          }
        }
        s.closedOrderId = req.orderId;
        s.capturedCents = s.accruedCents;
        s.status = CheckoutSessionStatus.CLOSED;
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

    async cancelSession(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      if (s?.closedOrderId) return refuse(RefusalCode.AP2_CHECKOUT_CLOSED, 'session is already closed');
      if (s) s.status = CheckoutSessionStatus.CANCELLED;
      return {outcome: {case: 'cancelled', value: {}}};
    },

    async updateSessionReceipt(req) {
      if (!req.checkoutId || !req.deliveryAttestationJws) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id and delivery_attestation_jws are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.AP2_MANDATE_MISSING, `unknown session "${req.checkoutId}"`);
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
        return refuse(RefusalCode.AP2_CART_HASH_MISMATCH, 'delivery_attestation_jws cart_hash does not match session cart');
      }
      if (typeof claims.proof_hash === 'string') s.committedProofHash = claims.proof_hash;
      return {outcome: {case: 'updated', value: {}}};
    },
  };

  const processorBillingHandlers: ServiceImpl<typeof ProcessorBillingService> = {
    async recordCharge(req) {
      if (!req.checkoutId || !req.idempotencyKey || !req.chargeReceiptJws) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id, idempotency_key, and charge_receipt_jws are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.AP2_MANDATE_MISSING, `unknown session "${req.checkoutId}"`);
      if (s.charges.has(req.idempotencyKey)) {
        return {
          outcome: {
            case: 'recorded',
            value: create(ProcessorChargeRecordedSchema, {
              duplicate: true,
              chargeReceiptJws: s.charges.get(req.idempotencyKey),
              authorization: authSummary(s),
            }),
          },
        };
      }
      if (s.status !== CheckoutSessionStatus.AUTHORIZED) {
        return refuse(RefusalCode.AP2_CHECKOUT_CLOSED, `session "${req.checkoutId}" is not authorized`);
      }
      let amountCents: number;
      let productId: string;
      let usage: ChargeUsageClaim | undefined;
      let discountCents: number | undefined;
      try {
        const claims = await verifyOrDecode(req.chargeReceiptJws, options.merchantPublicKey);
        if (claims.checkout_id !== req.checkoutId || claims.idempotency_key !== req.idempotencyKey) {
          return refuse(RefusalCode.AP2_CHARGE_INVALID, 'charge_receipt_jws does not match request');
        }
        if (typeof claims.product_id !== 'string' || claims.product_id === '') {
          return refuse(RefusalCode.AP2_CHARGE_INVALID, 'charge_receipt_jws product_id is required');
        }
        productId = claims.product_id;
        amountCents = Number(claims.amount_cents ?? 0);
        if (claims.usage !== undefined) {
          const u = claims.usage as Partial<ChargeUsageClaim>;
          if (typeof u !== 'object' || u === null || !parsePositiveDecimal(u.quantity) || !isUnitName(u.unit)) {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, 'charge_receipt_jws usage is invalid');
          }
          usage = {quantity: u.quantity!, unit: u.unit};
        }
        if (claims.discount_cents !== undefined) {
          if (typeof claims.discount_cents !== 'number' || !Number.isSafeInteger(claims.discount_cents) || claims.discount_cents >= 0) {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, 'charge_receipt_jws discount_cents must be a negative integer');
          }
          discountCents = claims.discount_cents;
        }
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.AP2_CHARGE_INVALID, 'charge_receipt_jws failed verification');
      }
      const line = s.products.find((p) => p.product_id === productId);
      if (!line) {
        return refuse(RefusalCode.AP2_CHARGE_INVALID, `product "${productId}" is not on the signed cart`);
      }
      if (line.price.type === 'discount') {
        return refuse(RefusalCode.AP2_CHARGE_INVALID, `product "${productId}" is a discount and applies to its target product`);
      }
      if (line.price.type === 'recurring') {
        return refuse(RefusalCode.AP2_CHARGE_INVALID, `product "${productId}" is recurring and bills through its subscription`);
      }
      const lineDiscount = discountCentsFor(s.products, productId);
      if (line.price.type === 'fixed') {
        const netAmount = line.price.amount_cents + lineDiscount;
        if (netAmount < 0 || amountCents !== netAmount) {
          return refuse(RefusalCode.AP2_CHARGE_INVALID, `fixed product "${productId}" bills exactly ${netAmount} cents`);
        }
        if (discountCents !== undefined && discountCents !== lineDiscount) {
          return refuse(RefusalCode.AP2_CHARGE_INVALID, `fixed product "${productId}" discount_cents mismatch`);
        }
        if (s.billedProducts.has(productId)) {
          return refuse(RefusalCode.AP2_CHARGE_INVALID, `fixed product "${productId}" is already billed`);
        }
      } else {
        const priorDiscount = s.discountAppliedByProduct.get(productId) ?? 0;
        const remainingDiscount = Math.min(0, lineDiscount - priorDiscount);
        if (line.price.rate) {
          if (!usage || usage.unit !== line.price.rate.unit) {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, `variable product "${productId}" requires usage in unit "${line.price.rate.unit}"`);
          }
          const bounds = rateBounds(usage.quantity, line.price.rate);
          if (!bounds) {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, `invalid usage quantity for product "${productId}"`);
          }
          if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, `variable product "${productId}" requires non-negative integer amount_cents`);
          }
          const candidates = [...new Set([Math.max(1, bounds.floorCents), Math.max(1, bounds.ceilCents)])];
          const matched = candidates.some((gross) => {
            const applied = remainingDiscount < 0 ? -Math.min(gross, -remainingDiscount) : 0;
            return gross + applied === amountCents && (discountCents ?? 0) === applied;
          });
          if (!matched) {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, `variable product "${productId}" amount_cents does not match unit rate and discount`);
          }
        } else {
          if (discountCents !== undefined) {
            if (lineDiscount === 0 || discountCents < remainingDiscount) {
              return refuse(RefusalCode.AP2_CHARGE_INVALID, `discount_cents exceeds remaining cart discount for product "${productId}"`);
            }
          }
          if (!Number.isSafeInteger(amountCents) || (discountCents !== undefined ? amountCents < 0 : amountCents <= 0)) {
            return refuse(RefusalCode.AP2_CHARGE_INVALID, `variable product "${productId}" requires a valid integer amount_cents`);
          }
        }
      }
      if (s.accruedCents + amountCents > s.budgetCents) {
        return {
          outcome: {
            case: 'reauthorizationRequired',
            value: create(ProcessorReauthorizationRequiredSchema, {
              approvalUrl: `${s.approvalUrl}/limit`,
              authorization: authSummary(s),
            }),
          },
        };
      }
      s.accruedCents += amountCents;
      s.charges.set(req.idempotencyKey, req.chargeReceiptJws);
      s.billedProducts.add(productId);
      s.billedByProduct.set(productId, (s.billedByProduct.get(productId) ?? 0) + amountCents);
      if (discountCents !== undefined) {
        s.discountAppliedByProduct.set(productId, (s.discountAppliedByProduct.get(productId) ?? 0) + discountCents);
      }
      return {
        outcome: {
          case: 'recorded',
          value: create(ProcessorChargeRecordedSchema, {
            duplicate: false,
            chargeReceiptJws: req.chargeReceiptJws,
            authorization: authSummary(s),
          }),
        },
      };
    },

    async recordSubscription(req) {
      if (!req.checkoutId || !req.productId || !req.idempotencyKey) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id, product_id, and idempotency_key are required');
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.AP2_MANDATE_MISSING, `unknown session "${req.checkoutId}"`);
      const existing = s.subscriptions.get(req.productId);
      if (existing?.idempotencyKey === req.idempotencyKey) {
        return {
          outcome: {
            case: 'recorded',
            value: create(ProcessorSubscriptionRecordedSchema, {
              duplicate: true,
              subscription: create(SessionSubscriptionSchema, {
                productId: existing.productId,
                status: existing.status,
                paidThrough: timestampFromMs(existing.paidThroughMs),
              }),
              authorization: authSummary(s),
            }),
          },
        };
      }
      if (s.status !== CheckoutSessionStatus.AUTHORIZED) {
        return refuse(RefusalCode.AP2_CHECKOUT_CLOSED, `session "${req.checkoutId}" is not authorized`);
      }
      const line = s.products.find((p) => p.product_id === req.productId);
      if (!line || line.price.type !== 'recurring') {
        return refuse(RefusalCode.AP2_CHARGE_INVALID, `product "${req.productId}" is not recurring`);
      }
      if (s.accruedCents + line.price.amount_cents > s.budgetCents) {
        return {
          outcome: {
            case: 'reauthorizationRequired',
            value: create(ProcessorReauthorizationRequiredSchema, {
              approvalUrl: `${s.approvalUrl}/limit`,
              authorization: authSummary(s),
            }),
          },
        };
      }
      s.accruedCents += line.price.amount_cents;
      const sub = {
        productId: req.productId,
        status: SubscriptionStatus.ACTIVE,
        paidThroughMs: Date.now() + 30 * 86_400_000,
        idempotencyKey: req.idempotencyKey,
      };
      s.subscriptions.set(req.productId, sub);
      return {
        outcome: {
          case: 'recorded',
          value: create(ProcessorSubscriptionRecordedSchema, {
            duplicate: false,
            subscription: create(SessionSubscriptionSchema, {
              productId: sub.productId,
              status: sub.status,
              paidThrough: timestampFromMs(sub.paidThroughMs),
            }),
            authorization: authSummary(s),
          }),
        },
      };
    },

    async cancelSessionSubscription(req) {
      if (!req.checkoutId || !req.productId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id and product_id are required');
      const sub = sessions.get(req.checkoutId)?.subscriptions.get(req.productId);
      if (sub) sub.status = SubscriptionStatus.CANCELLED;
      return {outcome: {case: 'cancelled', value: {}}};
    },
  };

  const buyerVaultHandlers: ServiceImpl<typeof BuyerVaultService> = {
    async listBuyerPaymentMethods(req) {
      if (!req.buyerId) return refuse(RefusalCode.INVALID_REQUEST, 'buyer_id is required');
      const cards = buyerCards.get(req.buyerId) ?? [];
      return {outcome: {case: 'list', value: {paymentMethods: cards.map((c) => create(SavedCardSchema, c))}}};
    },

    async vaultBuyerPaymentMethod(req) {
      if (!req.buyerId || !req.source.case) return refuse(RefusalCode.INVALID_REQUEST, 'buyer_id and vault source are required');
      const card: SavedCardRecord =
        req.source.case === 'fromToken'
          ? {
              cardId: `card_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              brand: req.source.value.brand,
              last4: req.source.value.last4,
              expMonth: req.source.value.expMonth,
              expYear: req.source.value.expYear,
              ...(req.source.value.label ? {label: req.source.value.label} : {}),
            }
          : {
              cardId: `card_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              brand: 'visa',
              last4: '4242',
              expMonth: 12,
              expYear: 2030,
              ...(req.source.value.label ? {label: req.source.value.label} : {}),
            };
      buyerCards.set(req.buyerId, [...(buyerCards.get(req.buyerId) ?? []), card]);
      return {outcome: {case: 'vaulted', value: {paymentMethod: create(SavedCardSchema, card)}}};
    },

    async detachBuyerPaymentMethod(req) {
      if (!req.cardId) return refuse(RefusalCode.INVALID_REQUEST, 'card_id is required');
      for (const [buyerId, list] of buyerCards.entries()) {
        if (list.some((c) => c.cardId === req.cardId)) {
          buyerCards.set(buyerId, list.filter((c) => c.cardId !== req.cardId));
          return {outcome: {case: 'detached', value: {}}};
        }
      }
      return refuse(RefusalCode.NOT_FOUND, `unknown card "${req.cardId}"`);
    },
  };

  const processorDisputeHandlers: ServiceImpl<typeof ProcessorDisputeService> = {
    async contestDispute(req) {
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

    async concedeDispute(req) {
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

  const walletHandlers: ServiceImpl<typeof WalletService> = {
    async getApprovalCheckout(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.NOT_FOUND, `unknown checkout "${req.checkoutId}"`);
      return {
        outcome: {
          case: 'checkout',
          value: create(ApprovalCheckoutSchema, {
            checkoutId: s.checkoutId,
            status: s.status,
            cartMandateJws: s.cartMandateJws,
            cartHash: s.cartHash,
            merchant: s.merchant,
            lines: s.products.map((p) => ({
              productId: p.product_id,
              productVersion: p.product_version ?? 1,
              title: p.title,
              ...(p.description ? {description: p.description} : {}),
              quantity: p.quantity,
              price: toProtoPrice(p.price),
              ...(p.applies_to_product_id ? {appliesToProductId: p.applies_to_product_id} : {}),
            })),
            maximumTotalCents: BigInt(s.budgetCents),
            currency: s.currency,
          }),
        },
      };
    },

    async acceptPaymentMandate(req) {
      if (!req.checkoutId || !req.paymentMandateJws) {
        return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id and payment_mandate_jws are required');
      }
      if (req.idempotencyKey) {
        const repeat = acceptedKeys.get(`${req.checkoutId}\n${req.idempotencyKey}`);
        if (repeat) return {outcome: {case: 'accepted', value: repeat}};
      }
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.NOT_FOUND, `unknown checkout "${req.checkoutId}"`);
      if (s.status !== CheckoutSessionStatus.AWAITING_APPROVAL) {
        return refuse(RefusalCode.AP2_CHECKOUT_CLOSED, `checkout "${req.checkoutId}" does not await approval`);
      }
      let claims: JWTPayload;
      try {
        claims = await verifyOrDecode(req.paymentMandateJws, options.walletPublicKey);
      } catch { // best-effort: a bad input is a refusal, not an error
        return refuse(RefusalCode.INVALID_REQUEST, 'payment_mandate_jws failed verification');
      }
      const constraints = claims.constraints as {
        'payment.reference'?: {conditional_transaction_id?: string};
        'payment.budget'?: {max?: number};
        'payment.allowed_payees'?: {allowed?: unknown};
      } | undefined;
      if (claims.checkout_id !== s.checkoutId || typeof claims.jti !== 'string') {
        return refuse(RefusalCode.INVALID_REQUEST, 'payment_mandate_jws names another checkout');
      }
      if (constraints?.['payment.reference']?.conditional_transaction_id !== s.cartHash) {
        return refuse(RefusalCode.AP2_CART_HASH_MISMATCH, 'payment_mandate_jws cart_hash mismatch');
      }
      const allowedPayees = constraints?.['payment.allowed_payees']?.allowed;
      if (allowedPayees !== undefined && (!Array.isArray(allowedPayees) || !allowedPayees.includes(s.merchant))) {
        return refuse(RefusalCode.AP2_CART_HASH_MISMATCH, 'payment_mandate_jws does not allow the cart merchant');
      }
      const paymentId = `pay_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof constraints?.['payment.budget']?.max === 'number') {
        s.budgetCents = constraints['payment.budget'].max;
      }
      const paymentReceiptJws = await new SignJWT({
        vct: 'ap2.payment_receipt.1',
        iss: issuer,
        aud: s.merchant,
        iat: nowSec,
        exp: nowSec + 300,
        payment_mandate_id: claims.jti,
        payment_id: paymentId,
        payment_status: {status: 'funds_escrowed'},
        payment_method_details: {cart_hash: s.cartHash, checkout_id: s.checkoutId, environment: 'sandbox'},
      })
        .setProtectedHeader({alg: processorKey.alg ?? 'ES256', typ: 'ap2+payment-receipt+jwt', kid: processorKey.kid})
        .sign(processorKey.privateKey);
      if (typeof claims.exp === 'number') s.mandateExpSec = claims.exp;
      s.status = CheckoutSessionStatus.AUTHORIZED;
      s.paymentMandateId = claims.jti;
      s.paymentId = paymentId;
      s.paymentMandateJws = req.paymentMandateJws;
      s.paymentReceiptJws = paymentReceiptJws;
      const accepted = {checkoutId: s.checkoutId, paymentMandateId: claims.jti, paymentId, paymentReceiptJws};
      if (req.idempotencyKey) acceptedKeys.set(`${req.checkoutId}\n${req.idempotencyKey}`, accepted);
      return {outcome: {case: 'accepted', value: accepted}};
    },

    async declineCheckout(req) {
      if (!req.checkoutId) return refuse(RefusalCode.INVALID_REQUEST, 'checkout_id is required');
      const s = sessions.get(req.checkoutId);
      if (!s) return refuse(RefusalCode.NOT_FOUND, `unknown checkout "${req.checkoutId}"`);
      if (s.status !== CheckoutSessionStatus.AWAITING_APPROVAL) {
        return refuse(RefusalCode.AP2_CHECKOUT_CLOSED, `checkout "${req.checkoutId}" does not await approval`);
      }
      s.status = CheckoutSessionStatus.DECLINED;
      return {outcome: {case: 'declined', value: {checkoutId: s.checkoutId}}};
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
    router.service(ProcessorSessionService, processorSessionHandlers);
    router.service(ProcessorBillingService, processorBillingHandlers);
    router.service(BuyerVaultService, buyerVaultHandlers);
    router.service(ProcessorDisputeService, processorDisputeHandlers);
    router.service(WalletService, walletHandlers);
  };
  const router = createConnectRouter({interceptors: [guard]});
  routes(router);
  const handlers = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const handler = handlers.get(new URL(req.url).pathname);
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
      buyerVault: buyerVaultHandlers,
      processorDispute: processorDisputeHandlers,
      wallet: walletHandlers,
    },
    routes,
    fetch: fetchImpl,
    openDispute,
  };
}
