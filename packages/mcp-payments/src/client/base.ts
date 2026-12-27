/**
 * @file What every client operation shares: the actor of a client, the reading of Lane's answers and refusals, client
 * signing, and the checks of a prepared cart and of the wallets in a handoff.
 */

import type {JWTVerifyGetKey} from 'jose';
import {sha256Hex} from '../lib/web-crypto.js';
import {priceOf, type LineItemPrice} from '../line-items/prices.js';
import type {DiscountLineItem, LineItemDefinition, LineItemDefinitionInput, LineItemInput} from '../line-items/line-items.js';
import {authorizationOf, type AuthorizationSummary} from '../checkout/checkout.js';
import {assertSafeHandoffUrl, requiredOf, walletOf, type CheckoutHandoffPayload, type WalletOption} from '../checkout/handoff.js';
import {normalizeCaller, type CallerIdentity, type CheckoutActor} from '../checkout/identities.js';
import {RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import {resolveVerifierKey, type LaneCryptoKey, type LaneIssuerKeySource} from '../lib/crypto.js';
import {stableJson, type JsonExtensions} from '../lib/json.js';
import {
  REFUSAL_CODES,
  WireError,
  centsFromProto,
  centsToProto,
  refusalCodeCodec,
  type RefusalCode,
  type BuyerField,
  type RefusalCodeValue,
  type SignedMandate,
  type UnsignedMandate,
  type WireUnsignedMandate,
} from '../lib/proto.js';
import {UNSIGNABLE_PRICE_ID, cartMandateMismatch, type PreparedCartLine} from '../mandates/prepared.js';
import {PaymentReceiptMandate, graphOf, type MandateGraph} from '../mandates/receipts.js';
import type {CartMandateLineTool} from '../mandates/cart-mandate.js';
import type {Signer} from '../signer/signers.js';
import {checkPreparedMandates, signMandates, type PreparedChecks} from '../signer/signing-hook.js';
import {LanePaymentsError, noOutcome, type Answer, type ProcessorClients} from '../transport/connect.js';
import {HOSTED_CARD_CHECKOUT, type PaymentMethod} from '../transport/providers.js';
import type {Provider} from '../transport/providers.js';
import {acceptedIssuersOf} from './payment-methods.js';
import type {MerchantConfig} from './merchant.js';

/**
 * What the operations of one `LanePayments` run on. A handoff may offer only the payment methods that the merchant
 * supports. With `clientSigning`, an RPC asks Lane for unsigned mandates, signs them with `signer` in the merchant
 * process and sends them back.
 */
export type LaneClient = {
  readonly merchant: MerchantConfig;
  readonly explicitResource?: boolean;
  readonly provider: Provider;
  readonly supportedPaymentMethods: readonly PaymentMethod[];
  readonly rpc: ProcessorClients;
  readonly signer: Signer;
  readonly clientSigning?: boolean;
  readonly processorKeySource?: LaneIssuerKeySource;
};

const processorVerifyKeys = new WeakMap<LaneClient, Promise<LaneCryptoKey | JWTVerifyGetKey>>();

function processorVerifyKeyOf(client: LaneClient): Promise<LaneCryptoKey | JWTVerifyGetKey> | null {
  const source = client.processorKeySource;
  if (!source) return null;
  const cached = processorVerifyKeys.get(client);
  if (cached) return cached;
  const pending = resolveVerifierKey(source).catch((err: unknown) => {
    if (processorVerifyKeys.get(client) === pending) processorVerifyKeys.delete(client);
    throw err;
  });
  processorVerifyKeys.set(client, pending);
  return pending;
}

const audMatches = (aud: string | readonly string[] | undefined, expected: string): boolean =>
  Array.isArray(aud) ? aud.includes(expected) : aud === expected;

/**
 * Verifies a processor-signed `PaymentReceiptMandate` JWS against `client.processorKeySource` when configured, or
 * decodes and checks its issuer, audience and expiry claims against `client.provider.keys` when no key source is bound.
 * Throws `LanePaymentsError` (502, `internal`) for a malformed, tampered or mismatched receipt.
 */
export async function verifyProcessorPaymentReceipt(
  client: LaneClient,
  receiptJws: string,
  expected: {audience: string; now?: () => number},
): Promise<PaymentReceiptMandate> {
  const expectedIssuer = client.provider.keys?.issuer;
  const keyPromise = processorVerifyKeyOf(client);
  if (keyPromise) {
    if (!expectedIssuer) {
      throw new LanePaymentsError(502, 'provider.keys.issuer is required to verify processor payment receipts', undefined, {code: 'internal'});
    }
    try {
      const verifyKey = await keyPromise;
      return await PaymentReceiptMandate.verifyJws(receiptJws, verifyKey, {
        expectedAudience: expected.audience,
        expectedIssuer,
        ...(expected.now ? {now: expected.now} : {}),
      });
    } catch (err) {
      throw new LanePaymentsError(
        502,
        `processor payment receipt failed verification: ${err instanceof Error ? err.message : 'invalid signature'}`,
        undefined,
        {code: 'internal'},
      );
    }
  }
  let receipt: PaymentReceiptMandate;
  try {
    receipt = PaymentReceiptMandate.fromJws(receiptJws);
  } catch (err) {
    throw new LanePaymentsError(
      502,
      `processor payment receipt is malformed: ${err instanceof Error ? err.message : 'invalid JWS'}`,
      undefined,
      {code: 'internal'},
    );
  }
  if (typeof receipt.exp !== 'number' || !Number.isFinite(receipt.exp)) {
    throw new LanePaymentsError(502, 'processor payment receipt is missing exp', undefined, {code: 'internal'});
  }
  if (expectedIssuer && receipt.iss !== expectedIssuer) {
    throw new LanePaymentsError(502, 'processor payment receipt issuer does not match provider.keys.issuer', undefined, {code: 'internal'});
  }
  if (expected.audience && !audMatches(receipt.aud, expected.audience)) {
    throw new LanePaymentsError(502, 'processor payment receipt audience does not match checkout resource', undefined, {code: 'internal'});
  }
  return receipt;
}

/** A caller as the merchant gives it; `null` or `undefined` means that no caller is authenticated. */
type GivenCaller = CallerIdentity | null | undefined;

/**
 * Where a client's actor comes from. `lane.as` and `lane.fromContext` pass a function that answers the caller, and
 * `lane.asMerchant()` passes `'merchant'`.
 */
type ActorSource = 'merchant' | (() => GivenCaller | Promise<GivenCaller>);

/** The refusal of an operation on a client with no authenticated caller. */
type Unauthenticated = {readonly ok: false; readonly client: LaneClient; readonly errorCode: RefusalCode; readonly message: string};

/** What an operation runs on: the internals and the actor, or the refusal of a client with no caller. */
export type Acting = {readonly ok: true; readonly client: LaneClient; readonly actor: CheckoutActor} | Unauthenticated;

/** What an operation that only a caller may run runs on: the internals and the caller, or the refusal. */
export type ActingCaller = {readonly ok: true; readonly client: LaneClient; readonly caller: CallerIdentity} | Unauthenticated;

/** The internals of a client and its actor, which `actor` resolves at most once. */
type Binding = {readonly client: LaneClient; readonly actor: () => Promise<CallerIdentity | 'merchant' | null>};

const UNAUTHENTICATED =
  'caller identity is required: run the call on lane.as(caller), on lane.fromContext(ctx) with resolveCaller, or on lane.asMerchant() for trusted merchant background work';

async function resolve(source: ActorSource): Promise<CallerIdentity | 'merchant' | null> {
  if (source === 'merchant') return 'merchant';
  return normalizeCaller(await source());
}

let read: (from: ActorClient) => Binding;
let write: (to: ActorClient, binding: Binding) => void;

/**
 * The base class of every client that acts for one actor: a caller, or the merchant. Its internals are in a private
 * field, so a merchant cannot reach the service clients and a `{...client}` copy runs nothing. The first operation
 * resolves the actor, and every client derived from it shares the answer.
 */
export abstract class ActorClient {
  #binding: Binding | undefined;

  static {
    read = (from) => {
      if (!from.#binding) throw new TypeError('the client must come from lane.as, lane.fromContext or lane.asMerchant');
      return from.#binding;
    };
    write = (to, binding) => {
      to.#binding = binding;
    };
  }
}

/** Binds `to` to `client` and the actor `source`, and answers `to`. A rejected resolution is not cached. */
export function bindActor<C extends ActorClient>(to: C, client: LaneClient, source: ActorSource): C {
  let actor: Promise<CallerIdentity | 'merchant' | null> | undefined;
  write(to, {
    client,
    actor: () => {
      if (!actor) {
        const pending = resolve(source).catch((err: unknown) => {
          if (actor === pending) actor = undefined;
          throw err;
        });
        actor = pending;
      }
      return actor;
    },
  });
  return to;
}

/** Binds `to` to the internals and the actor of `from`, so that both resolve the actor once, and answers `to`. */
export function deriveActor<C extends ActorClient>(from: ActorClient, to: C): C {
  write(to, read(from));
  return to;
}

/** Answers the internals and the actor of `from`, or the refusal when it has no authenticated caller. */
export async function actingOf(from: ActorClient): Promise<Acting> {
  const {client, actor} = read(from);
  const resolved = await actor();
  if (!resolved) return {ok: false, client, errorCode: 'caller_unauthenticated', message: UNAUTHENTICATED};
  return {ok: true, client, actor: resolved};
}

/** Answers the internals and the caller of `from`, or the refusal when it acts for the merchant or for no caller. */
export async function callerOf(from: ActorClient): Promise<ActingCaller> {
  const {client, actor} = read(from);
  const resolved = await actor();
  if (!resolved || resolved === 'merchant') {
    return {ok: false, client, errorCode: 'caller_unauthenticated', message: UNAUTHENTICATED};
  }
  return {ok: true, client, caller: resolved};
}

const AP2: ReadonlySet<string> = new Set(REFUSAL_CODES);

/** The `outcome` of a response: one member of a oneof, or none. */
type Outcome = {case: string | undefined; value?: unknown};

/** A refusal with an AP2 code, as `settled` answers it. */
type Refused = {readonly case: 'refused'; readonly errorCode: RefusalCode; readonly message: string};

function ap2Refusal(value: unknown): Refused {
  const {code: rawCode, message} = value as {code: number | RefusalCodeValue; message: string};
  const code = typeof rawCode === 'number' ? refusalCodeCodec.fromProto(rawCode, 'refusal.code') : rawCode;
  if (AP2.has(code)) return {case: 'refused', errorCode: code as RefusalCode, message};
  throw Object.assign(code === 'invalid_request' ? new TypeError(message) : new Error(`${code}: ${message}`), {code});
}

/**
 * Answers the answer member of `outcome`, or the `refused` member for an AP2 refusal. Throws a `TypeError` for
 * `invalid_request` and an `Error` for `unauthorized` or `not_found`, each with `code`, and `LanePaymentsError` for a
 * response with no member.
 */
export function settled<O extends Outcome>(outcome: O): Answer<O> | Refused {
  if (outcome.case === undefined) throw noOutcome();
  return outcome.case === 'refusal' ? ap2Refusal(outcome.value) : (outcome as Answer<O>);
}

/** Answers the answer member of `outcome` like `settled`, and throws an `Error` with `code` for an AP2 refusal. */
export function answered<O extends Outcome>(outcome: O): Answer<O> {
  const s = settled(outcome);
  if (s.case === 'refused') throw Object.assign(new Error(`${(s as Refused).errorCode}: ${(s as Refused).message}`), {code: (s as Refused).errorCode});
  return s as Answer<O>;
}

/** Answers the mandates reachable from the checkout, their links, and the charge receipts of the checkout in Lane's order. */
export async function mandateGraph(client: LaneClient, checkoutId: string): Promise<MandateGraph> {
  return graphOf(answered((await client.rpc.checkout.getCheckoutMandateGraph({checkoutId})).outcome).value);
}

/** Answers an MCP error result whose text is the JSON `{error, message}` of an AP2 refusal. */
export function refusalResult(code: RefusalCode, message: string): McpToolResult {
  return {
    isError: true,
    content: [{type: 'text', text: JSON.stringify({error: code, message})}],
  };
}

/** The `refused` answer of `emitCharge` and `updatePricing`, with its MCP error result. */
export type StatusRefused = {
  status: typeof RecordStatus.Refused;
  errorCode: RefusalCode;
  message: string;
  response: McpToolResult;
};

/** Builds a `StatusRefused` result with its MCP error payload. */
export const statusRefused = (errorCode: RefusalCode, message: string): StatusRefused => ({
  status: RecordStatus.Refused,
  errorCode,
  message,
  response: refusalResult(errorCode, message),
});

/** The `ok: false` answer of settlement, cancellation and `updateChargeReceipt` calls, with its MCP error result. */
export type OkRefused = {
  ok: false;
  errorCode: RefusalCode;
  message: string;
  response: McpToolResult;
};

/** Builds an `OkRefused` result with its MCP error payload. */
export const okRefused = (errorCode: RefusalCode, message: string): OkRefused => ({
  ok: false,
  errorCode,
  message,
  response: refusalResult(errorCode, message),
});

/** The `emitCharge` and `updatePricing` answer when an operation exceeds the authorization or needs a new approval. */
export type ReauthorizationRequiredResult = {
  status: typeof RecordStatus.ReauthorizationRequired;
  checkoutId: string;
  /** The key the SDK sent; retry with it after the buyer approves. */
  idempotencyKey: string;
  /** The processor's id of this reauthorization, when it sends one. */
  reauthorizationId?: string;
  /** The wallet URL of the checkout, which the agent passes to the wallet that approves. */
  checkoutUrl: string;
  /** Budget ceiling requested for the replacement mandate, in integer cents, when reported. */
  requestedBudgetCents?: number;
  /** The expected total that needs the new approval, in integer cents, when reported. */
  expectedTotalCents?: number;
  /** Merchant- or processor-supplied reason for the reauthorization, when reported. */
  reason?: string;
  /** The wallets that can approve, each with an approval MCP tool or the hosted wallet page. */
  wallets: readonly WalletOption[];
  /** The authorization that refused the operation, or `null` when Lane sends none. */
  authorization: AuthorizationSummary | null;
  response: McpToolResult;
};

/** A `ReauthorizationRequired` answer in wire form. */
type ReauthorizationWire = {
  readonly checkoutId: string;
  readonly idempotencyKey: string;
  readonly reauthorizationId?: string;
  readonly checkoutUrl: string;
  readonly requestedBudgetCents?: bigint;
  readonly expectedTotalCents?: bigint;
  readonly reason?: string;
  readonly wallets: readonly Parameters<typeof walletOf>[0][];
  readonly authorization?: Parameters<typeof authorizationOf>[0];
};

/** Decodes a `ReauthorizationRequired` answer and builds its MCP result with `nextStep`. */
export function reauthorizationResult(
  value: ReauthorizationWire,
  methods: readonly PaymentMethod[],
  nextStep: {wallet: string; hosted: string},
  provider?: Provider,
): ReauthorizationRequiredResult {
  assertCheckoutUrlOrigin(value.checkoutUrl, 'reauthorization_required.checkout_url', provider);
  const walletOptions = value.wallets.map((w, i) => walletOf(w, `reauthorization_required.wallets[${i}]`));
  assertSupportedMethods(walletOptions, methods, provider);
  const requestedBudgetCents =
    value.requestedBudgetCents !== undefined
      ? centsFromProto(value.requestedBudgetCents, 'reauthorization_required.requested_budget_cents')
      : undefined;
  const expectedTotalCents =
    value.expectedTotalCents !== undefined
      ? centsFromProto(value.expectedTotalCents, 'reauthorization_required.expected_total_cents')
      : undefined;
  return {
    status: RecordStatus.ReauthorizationRequired,
    checkoutId: value.checkoutId,
    idempotencyKey: value.idempotencyKey,
    ...(value.reauthorizationId ? {reauthorizationId: value.reauthorizationId} : {}),
    checkoutUrl: value.checkoutUrl,
    ...(requestedBudgetCents !== undefined ? {requestedBudgetCents} : {}),
    ...(expectedTotalCents !== undefined ? {expectedTotalCents} : {}),
    ...(value.reason ? {reason: value.reason} : {}),
    wallets: walletOptions,
    authorization: authorizationOf(value.authorization),
    response: plainOutboundResult({
      status: RecordStatus.ReauthorizationRequired,
      checkout_id: value.checkoutId,
      ...(value.reauthorizationId ? {reauthorization_id: value.reauthorizationId} : {}),
      checkout_url: value.checkoutUrl,
      ...(requestedBudgetCents !== undefined ? {requested_budget_cents: requestedBudgetCents} : {}),
      ...(expectedTotalCents !== undefined ? {expected_total_cents: expectedTotalCents} : {}),
      ...(value.reason ? {reason: value.reason} : {}),
      ...(walletOptions.length > 0 ? {wallets: walletOptions} : {}),
      next_step: walletOptions.some((w) => w.tool !== undefined) ? nextStep.wallet : nextStep.hosted,
    }),
  };
}

/** Converts optional integer cents within `bounds` to `int64`. Throws `TypeError` with `code` `invalid_request`. */
export function checkedCents(
  value: number | undefined,
  field: string,
  bounds: {min?: number; max?: number; protoField?: string} = {},
): bigint | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) {
    throw Object.assign(new TypeError(`${field} must be integer cents; got ${String(value)}`), {code: 'invalid_request'});
  }
  if (bounds.min !== undefined && value < bounds.min) {
    throw Object.assign(new TypeError(`${field} must be an integer >= ${bounds.min}; got ${String(value)}`), {code: 'invalid_request'});
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw Object.assign(new TypeError(`${field} must be an integer <= ${bounds.max}; got ${String(value)}`), {code: 'invalid_request'});
  }
  return centsToProto(value, bounds.protoField ?? field);
}

/** A `SigningRequired` answer in wire form. */
type SigningRequiredWire = {
  readonly checkoutId?: string;
  readonly mandates: readonly WireUnsignedMandate[];
};

/**
 * Runs `send`. While Lane answers `signingRequired`, it checks and signs the prepared mandates and sends them back, at
 * most `maxRounds` times, 1 by default. Throws `LanePaymentsError` 502 for a signing request after that, or on a client
 * without `clientSigning`.
 */
export async function withClientSigning<O extends Outcome>(
  client: LaneClient,
  rpc: {readonly name: string; readonly field: string; readonly maxRounds?: number},
  send: (signedMandates?: readonly SignedMandate[]) => Promise<{outcome: O}>,
  checksFor: (prepared: SigningRequiredWire) => PreparedChecks | Promise<PreparedChecks>,
): Promise<Exclude<O, {case: 'signingRequired'}>> {
  const maxRounds = rpc.maxRounds ?? 1;
  const signedByKind = new Map<SignedMandate['kind'], SignedMandate>();
  let outcome = (await send()).outcome;
  for (let round = 0; outcome.case === 'signingRequired'; round++) {
    if (!client.clientSigning) {
      throw new LanePaymentsError(
        502,
        `unexpected signing_required response from ${rpc.name} when clientSigning is disabled`,
        undefined,
        {code: 'internal'},
      );
    }
    if (round >= maxRounds) {
      const msg =
        maxRounds === 1
          ? `unexpected second signing_required response from ${rpc.name}`
          : `${rpc.name} asked to sign more rounds than allowed`;
      throw new LanePaymentsError(502, msg, undefined, {code: 'internal'});
    }
    const prepared = outcome.value as SigningRequiredWire;
    const checked = await checkPreparedMandates(rpc.field, prepared, await checksFor(prepared));
    for (const s of await signMandates(checked, client.signer)) signedByKind.set(s.kind, s);
    outcome = (await send([...signedByKind.values()])).outcome;
  }
  return outcome as Exclude<O, {case: 'signingRequired'}>;
}

/**
 * Answers an MCP result with the tool output `content` and `structuredContent` that the merchant passes.
 * Without `content`, the text is the indented JSON of `fallbackSummary`.
 */
export const plainOutboundResult = (
  fallbackSummary: Record<string, unknown>,
  output?: {content?: McpToolResult['content']; structuredContent?: Record<string, unknown>},
): McpToolResult => ({
  content: output?.content ?? [{type: 'text', text: JSON.stringify(fallbackSummary, null, 2)}],
  ...(output?.structuredContent ? {structuredContent: output.structuredContent} : {}),
});

/** Answers the `args_hash` of `args`, the SHA-256 of its `stableJson` as 64 lowercase hex characters. */
export async function argsHash(args: unknown): Promise<string> {
  return sha256Hex(stableJson(args));
}

const lineItemIdOf = (
  lineItemId?: string,
  item?: string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem,
  id?: string,
) => lineItemId ?? (typeof item === 'string' ? item : item?.id) ?? id;

/** The lines that a call names: its `lineItems`, or the one line of its `price`; `undefined` when it names none. */
export function callLines(call: {
  lineItems?: readonly LineItemInput[];
  price?: number | LineItemPrice;
  lineItemId?: string;
  item?: string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem;
  quantity?: number;
}): PreparedCartLine[] | undefined {
  if (call.lineItems?.length) {
    return call.lineItems.map((l) => ({
      lineItemId: lineItemIdOf(l.lineItemId, l.item, l.id),
      quantity: l.quantity ?? 1,
      ...(l.price !== undefined ? {price: priceOf(l.price)} : {}),
    }));
  }
  if (call.price === undefined) return undefined;
  return [{lineItemId: lineItemIdOf(call.lineItemId, call.item), quantity: call.quantity ?? 1, price: priceOf(call.price)}];
}

/**
 * Builds the check that a prepared `cart` mandate matches the call, with the client's provider as its only accepted
 * processor. Throws `TypeError` under client signing for a line that names a `priceId`.
 */
export function cartCheckFor(
  client: LaneClient,
  call: {
    resource: string;
    sub: string;
    tool?: string;
    argsHash?: string;
    contractHash?: string;
    lineTools?: readonly CartMandateLineTool[];
    lines?: readonly PreparedCartLine[];
    budgetCents?: number;
    expectedTotalCents?: number;
    description?: string;
    requiredBuyerFields?: readonly BuyerField[];
    quoteExtensions?: JsonExtensions;
    expiresInSeconds?: number;
    supportedPaymentMethods?: readonly PaymentMethod[];
  },
): (mandate: UnsignedMandate) => Promise<string | undefined> {
  if (client.clientSigning && call.lines?.some((l) => l.price === undefined)) throw new TypeError(UNSIGNABLE_PRICE_ID);
  const acceptedProcessors = client.provider.keys ? [client.provider.keys.issuer] : undefined;
  const acceptedWallets = acceptedIssuersOf(call.supportedPaymentMethods ?? client.supportedPaymentMethods, client.provider);
  return (m) =>
    cartMandateMismatch(m, {
      resource: call.resource,
      sub: call.sub,
      toolName: call.tool ?? '',
      argsHash: call.argsHash ?? '',
      ...(call.contractHash ? {contractHash: call.contractHash} : {}),
      ...(call.lineTools ? {lineTools: call.lineTools} : {}),
      ...(call.lines ? {lines: call.lines} : {}),
      ...(call.budgetCents !== undefined ? {budgetCents: call.budgetCents} : {}),
      ...(call.expectedTotalCents !== undefined ? {expectedTotalCents: call.expectedTotalCents} : {}),
      ...(call.description !== undefined ? {description: call.description} : {}),
      ...(acceptedProcessors ? {acceptedProcessors} : {}),
      acceptedWallets,
      ...(call.requiredBuyerFields ? {requiredBuyerFields: call.requiredBuyerFields} : {}),
      quoteExtensions: call.quoteExtensions,
      ...(call.expiresInSeconds !== undefined ? {expiresInSeconds: call.expiresInSeconds} : {}),
    });
}

function assertCheckoutUrlOrigin(raw: string, field: string, provider: Provider | undefined): void {
  const url = assertSafeHandoffUrl(raw, field);
  if (!provider) return;
  const allowed = new Set<string>();
  const base = URL.parse(provider.baseUrl);
  if (base) allowed.add(base.origin);
  const jwks = provider.keys?.jwksUrl ? URL.parse(provider.keys.jwksUrl) : null;
  if (jwks) allowed.add(jwks.origin);
  if (!allowed.has(url.origin)) {
    throw new WireError(`${field} origin does not match provider.base_url`);
  }
}

const LANE_PAYMENT_SCREEN_PREFIX = '/api/public/pay/';

function assertApprovalUrlOrigin(raw: string, field: string, provider: Provider | undefined): void {
  const url = assertSafeHandoffUrl(raw, field);
  if (!provider) return;
  const allowed = new Set<string>();
  const hosted = provider.processor?.hostedCheckoutUrl ? URL.parse(provider.processor.hostedCheckoutUrl) : null;
  if (hosted) allowed.add(hosted.origin);
  const base = URL.parse(provider.baseUrl);
  if (base) allowed.add(base.origin);
  if (
    provider.id === 'lane' &&
    base &&
    base.hostname.startsWith('pay.') &&
    url.protocol === base.protocol &&
    url.port === base.port &&
    url.hostname === `api.${base.hostname.slice(4)}` &&
    url.pathname.startsWith(LANE_PAYMENT_SCREEN_PREFIX)
  ) {
    return;
  }
  if (!allowed.has(url.origin)) {
    throw new WireError(`${field} origin does not match provider.processor.hosted_checkout_url`);
  }
}

/**
 * Throws `WireError` for a wallet option outside `methods`: a tool that is not the approval tool of a listed wallet, an
 * `approval_url` without `HOSTED_CARD_CHECKOUT`, or a `checkout_url` / `approval_url` outside the provider origins.
 */
function assertSupportedMethods(options: readonly WalletOption[], methods: readonly PaymentMethod[], provider?: Provider): void {
  for (const [i, o] of options.entries()) {
    assertCheckoutUrlOrigin(o.checkout_url, `wallets[${i}].checkout_url`, provider);
    if (o.tool !== undefined && !methods.some((m) => m !== HOSTED_CARD_CHECKOUT && m.wallet?.approvalMcpTool === o.tool)) {
      throw new WireError(`wallets[${i}].tool is not the approval tool of a supported payment method of this client`);
    }
    if (o.approval_url !== undefined) {
      if (!methods.includes(HOSTED_CARD_CHECKOUT)) {
        throw new WireError(`wallets[${i}].approval_url offers the hosted card checkout, which is not a supported payment method of this client`);
      }
      assertApprovalUrlOrigin(o.approval_url, `wallets[${i}].approval_url`, provider);
    }
  }
}

/**
 * Answers the handoff for the agent of a `payment_required` answer, with the tool arguments added back. Throws
 * `WireError` for a wallet option that offers no payment method of `methods` or a URL outside the provider origins.
 */
export function handoffOf(
  p: Parameters<typeof requiredOf>[0],
  args: unknown,
  methods: readonly PaymentMethod[],
  provider?: Provider,
): CheckoutHandoffPayload {
  const {requested_buyer_fields, accepted_processors, wallets: options, next_step, ...head} = requiredOf(p);
  assertCheckoutUrlOrigin(head.checkout_url, 'checkout_url', provider);
  assertSupportedMethods(options, methods, provider);
  return {
    ...head,
    arguments: args,
    ...(requested_buyer_fields ? {requested_buyer_fields} : {}),
    accepted_processors,
    wallets: options,
    next_step,
  };
}
