/**
 * @file Shared client internals: `ActorClient`, `LaneClient`, `ToolContracts`, service answer handling (`settled`,
 * `answered`), client-signing orchestration (`withClientSigning`), shared refusal and reauthorization results, MCP
 * tool results (`ap2ErrorResult`, `plainOutboundResult`), and local purchase helpers (`argsHash`, `callLines`,
 * `cartCheck`, `handoffOf`).
 */

import {createHash} from 'node:crypto';
import type {LineItemPrice} from '../line-items/prices.js';
import type {DiscountLineItem, LineItemDefinition, LineItemDefinitionInput, LineItemInput} from '../line-items/line-items.js';
import {authorizationOf, type AuthorizationSummary} from '../checkout/checkout.js';
import {methodOf, requiredOf, type CheckoutHandoffPayload, type SupportedPaymentMethodDescriptor} from '../checkout/handoff.js';
import {normalizeCaller, type CallerIdentity, type CheckoutActor} from '../checkout/identities.js';
import {RecordStatus} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import {stableJson, type JsonExtensions} from '../lib/json.js';
import {
  AP2_ERROR_CODES,
  WireError,
  centsFromProto,
  centsToProto,
  refusalCodeCodec,
  type Ap2ErrorCode,
  type BuyerField,
  type PaymentMethodRail,
  type RefusalCodeValue,
  type SavePaymentMethodMode,
  type SignedMandate,
  type UnsignedMandate,
  type WireUnsignedMandate,
} from '../lib/proto.js';
import {UNSIGNABLE_PRICE_ID, cartMandateMismatch, type PreparedCartLine} from '../mandates/prepared.js';
import type {Signer} from '../signer/signers.js';
import {checkPreparedMandates, signMandates, type PreparedChecks} from '../signer/signing-hook.js';
import {LaneManagedApiError, noOutcome, type Answer, type ProcessorClients} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import type {MerchantConfig} from './merchant.js';

/**
 * The contract hash of each tool that `LanePayments.registerTools` registered, by tool name, in process memory.
 * Each `LaneClient` holds one; `requirePayment` reads the hash of its tool when the call passes no
 * `contractHash`. A registration with an empty name or hash changes nothing.
 */
export class ToolContracts {
  private readonly hashes = new Map<string, string>();

  register(toolName: string, contractHash: string): void {
    if (toolName && contractHash) {
      this.hashes.set(toolName, contractHash);
    }
  }

  get(toolName: string): string | null {
    return this.hashes.get(toolName) ?? null;
  }
}

/**
 * What the public operations run on: the merchant, the processor, the wallets whose approval tool a handoff may name,
 * the service clients and the local helpers of one `LanePayments` record. When `clientSigning` is true, Connect RPCs
 * request unsigned artifacts from Lane, sign them with `signer` in the merchant process, and resubmit the compact JWSs.
 */
export type LaneClient = {
  readonly merchant: MerchantConfig;
  readonly explicitResource?: boolean;
  readonly provider: Provider;
  readonly wallets: readonly Provider[];
  readonly rpc: ProcessorClients;
  readonly toolContracts: ToolContracts;
  readonly paymentMethods?: readonly PaymentMethodRail[];
  readonly savePaymentMethod?: SavePaymentMethodMode;
  readonly signer: Signer;
  readonly clientSigning?: boolean;
};

/** A caller as the merchant gives it; `null` or `undefined` means that no caller is authenticated. */
type GivenCaller = CallerIdentity | null | undefined;

/**
 * Where the actor of a client comes from: a function that answers the caller, at once or as a promise (`lane.as`
 * and `lane.fromContext` build one), or `'merchant'` for `lane.asMerchant()`.
 */
export type ActorSource = 'merchant' | (() => GivenCaller | Promise<GivenCaller>);

/** The refusal of an operation on a client with no authenticated caller, with the internals of the client. */
type Unauthenticated = {readonly ok: false; readonly client: LaneClient; readonly errorCode: Ap2ErrorCode; readonly message: string};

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
 * The base class of every client that acts for one actor: a caller, or the merchant. It holds the internals of its
 * `LanePayments` record and the source of its actor in private fields, so a merchant cannot reach the service clients and
 * a `{...client}` copy runs nothing. It resolves the actor at most once, on the first operation, and every client
 * derived from it shares the answer. An operation on a client with no authenticated caller answers
 * `ap2_caller_unauthenticated`.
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

/** Binds `to` to the internals `client` and the actor `source`, and answers `to`. A rejected resolution is not cached. */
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
  if (!resolved) return {ok: false, client, errorCode: 'ap2_caller_unauthenticated', message: UNAUTHENTICATED};
  return {ok: true, client, actor: resolved};
}

/** Answers the internals and the caller of `from`, or the refusal when it has no authenticated caller. */
export async function callerOf(from: ActorClient): Promise<ActingCaller> {
  const {client, actor} = read(from);
  const resolved = await actor();
  if (!resolved || resolved === 'merchant') {
    return {ok: false, client, errorCode: 'ap2_caller_unauthenticated', message: UNAUTHENTICATED};
  }
  return {ok: true, client, caller: resolved};
}

const AP2: ReadonlySet<string> = new Set(AP2_ERROR_CODES);

/** The `outcome` of a response: one member of a oneof, or none. */
type Outcome = {case: string | undefined; value?: unknown};

/** A refusal with an AP2 code, as `settled` answers it. */
export type Refused = {readonly case: 'refused'; readonly errorCode: Ap2ErrorCode; readonly message: string};

function ap2Refusal(value: unknown): Refused {
  const {code: rawCode, message} = value as {code: number | RefusalCodeValue; message: string};
  const code = typeof rawCode === 'number' ? refusalCodeCodec.fromProto(rawCode, 'refusal.code') : rawCode;
  if (AP2.has(code)) return {case: 'refused', errorCode: code as Ap2ErrorCode, message};
  throw Object.assign(code === 'invalid_request' ? new TypeError(message) : new Error(`${code}: ${message}`), {code});
}

/**
 * Answers the answer member of `outcome`, or the `refused` member for a refusal with an AP2 code. Throws for a
 * request refusal: a `TypeError` for `invalid_request` and an `Error` for `not_found`, each with `code`; and
 * `LaneManagedApiError` for a response with no member.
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

/** Answers an MCP error result whose text is the JSON `{error, message}` of an AP2 refusal. */
export function ap2ErrorResult(code: Ap2ErrorCode, message: string): McpToolResult {
  return {
    isError: true,
    content: [{type: 'text', text: JSON.stringify({error: code, message})}],
  };
}

/** Shared `refused` branch for `status`-discriminated billing and pricing results. */
export type StatusRefused = {
  status: typeof RecordStatus.Refused;
  errorCode: Ap2ErrorCode;
  message: string;
  response: McpToolResult;
};

/** Builds a `StatusRefused` result with its MCP error payload. */
export const statusRefused = (errorCode: Ap2ErrorCode, message: string): StatusRefused => ({
  status: RecordStatus.Refused,
  errorCode,
  message,
  response: ap2ErrorResult(errorCode, message),
});

/** Shared `ok: false` branch for settlement and cancellation results. */
export type OkRefused = {
  ok: false;
  errorCode: Ap2ErrorCode;
  message: string;
  response: McpToolResult;
};

/** Builds an `OkRefused` result with its MCP error payload. */
export const okRefused = (errorCode: Ap2ErrorCode, message: string): OkRefused => ({
  ok: false,
  errorCode,
  message,
  response: ap2ErrorResult(errorCode, message),
});

/**
 * Shared `reauthorization_required` outcome returned by `emitCharge` and `updatePricing` when the operation exceeds
 * the live authorization window or requires buyer re-approval.
 */
export type ReauthorizationRequiredResult = {
  status: typeof RecordStatus.ReauthorizationRequired;
  checkoutId: string;
  /** The key the SDK sent; retry with it after the buyer approves. */
  idempotencyKey: string;
  /** Processor-issued identifier for this reauthorization challenge, when provided. */
  reauthorizationId?: string;
  approvalUrl: URL;
  /** Budget ceiling requested for the replacement mandate, in integer cents, when reported. */
  requestedBudgetCents?: number;
  /** Predicted total in integer cents that triggered reauthorization, when reported. */
  predictedBudgetCents?: number;
  /** Merchant- or processor-supplied reason for the reauthorization, when reported. */
  reason?: string;
  /** Wallet MCP tools and hosted approval methods the agent or user can invoke to complete reauthorization. */
  supportedPaymentMethods: readonly SupportedPaymentMethodDescriptor[];
  /** Admission state of the window that refused the operation, or `null` when absent. */
  authorization: AuthorizationSummary | null;
  response: McpToolResult;
};

/** Wire shape of a processor `ReauthorizationRequired` outcome across billing and pricing RPCs. */
type ReauthorizationWire = {
  readonly checkoutId: string;
  readonly idempotencyKey: string;
  readonly reauthorizationId?: string;
  readonly approvalUrl: string;
  readonly requestedBudgetCents?: bigint;
  readonly predictedBudgetCents?: bigint;
  readonly reason?: string;
  readonly supportedPaymentMethods: readonly Parameters<typeof methodOf>[0][];
  readonly authorization?: Parameters<typeof authorizationOf>[0];
};

/** Converts a `ReauthorizationRequired` proto answer into a `ReauthorizationRequiredResult` and MCP handoff response. */
export function reauthorizationResult(
  value: ReauthorizationWire,
  wallets: readonly Provider[],
  nextStep: {wallet: string; hosted: string},
): ReauthorizationRequiredResult {
  const approvalUrl = new URL(value.approvalUrl);
  const supportedPaymentMethods = value.supportedPaymentMethods.map((m, i) =>
    methodOf(m, `reauthorization_required.supported_payment_methods[${i}]`),
  );
  assertWalletPaymentMethods(supportedPaymentMethods, wallets);
  const requestedBudgetCents =
    value.requestedBudgetCents !== undefined
      ? centsFromProto(value.requestedBudgetCents, 'reauthorization_required.requested_budget_cents')
      : undefined;
  const predictedBudgetCents =
    value.predictedBudgetCents !== undefined
      ? centsFromProto(value.predictedBudgetCents, 'reauthorization_required.predicted_budget_cents')
      : undefined;
  return {
    status: RecordStatus.ReauthorizationRequired,
    checkoutId: value.checkoutId,
    idempotencyKey: value.idempotencyKey,
    ...(value.reauthorizationId ? {reauthorizationId: value.reauthorizationId} : {}),
    approvalUrl,
    ...(requestedBudgetCents !== undefined ? {requestedBudgetCents} : {}),
    ...(predictedBudgetCents !== undefined ? {predictedBudgetCents} : {}),
    ...(value.reason ? {reason: value.reason} : {}),
    supportedPaymentMethods,
    authorization: authorizationOf(value.authorization),
    response: plainOutboundResult({
      status: RecordStatus.ReauthorizationRequired,
      checkout_id: value.checkoutId,
      ...(value.reauthorizationId ? {reauthorization_id: value.reauthorizationId} : {}),
      approval_url: approvalUrl.href,
      ...(requestedBudgetCents !== undefined ? {requested_budget_cents: requestedBudgetCents} : {}),
      ...(predictedBudgetCents !== undefined ? {predicted_budget_cents: predictedBudgetCents} : {}),
      ...(value.reason ? {reason: value.reason} : {}),
      ...(supportedPaymentMethods.length > 0 ? {supported_payment_methods: supportedPaymentMethods} : {}),
      next_step: supportedPaymentMethods.some((m) => m.method === 'wallet') ? nextStep.wallet : nextStep.hosted,
    }),
  };
}

/** Validates an optional integer cents input and converts it to proto `int64`, throwing `TypeError` (`invalid_request`) on failure. */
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

/** Wire shape of a `SigningRequired` outcome returned by signing-capable RPCs. */
export type SigningRequiredWire = {
  readonly checkoutId?: string;
  readonly mandates: readonly WireUnsignedMandate[];
};

/**
 * Runs a signing-capable RPC, checking and locally signing prepared mandates whenever the processor answers
 * `signingRequired` (up to `maxRounds`, default 1). Fails closed with `LaneManagedApiError` 502 if `signingRequired`
 * arrives when `clientSigning` is disabled or exceeds `maxRounds`.
 */
export async function withClientSigning<O extends Outcome>(
  client: LaneClient,
  rpc: {readonly name: string; readonly field: string; readonly maxRounds?: number},
  send: (signedMandates?: readonly SignedMandate[]) => Promise<{outcome: O}>,
  checksFor: (prepared: SigningRequiredWire) => PreparedChecks,
): Promise<Exclude<O, {case: 'signingRequired'}>> {
  const maxRounds = rpc.maxRounds ?? 1;
  const signed: SignedMandate[] = [];
  let outcome = (await send()).outcome;
  for (let round = 0; outcome.case === 'signingRequired'; round++) {
    if (!client.clientSigning) {
      throw new LaneManagedApiError(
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
          : `${rpc.name} asked to sign more rounds than a charge has`;
      throw new LaneManagedApiError(502, msg, undefined, {code: 'internal'});
    }
    const prepared = outcome.value as SigningRequiredWire;
    const checked = checkPreparedMandates(rpc.field, prepared, checksFor(prepared));
    signed.push(...(await signMandates(checked, client.signer)));
    outcome = (await send(signed)).outcome;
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

/**
 * Answers the SHA-256 of the canonical JSON (`stableJson`) of `args`, as 64 lowercase hex characters: the
 * `args_hash` of a `requirePayment` request.
 */
export function argsHash(args: unknown): string {
  return createHash('sha256').update(stableJson(args)).digest('hex');
}

const lineItemIdOf = (
  lineItemId?: string,
  item?: string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem,
  id?: string,
) => lineItemId ?? (typeof item === 'string' ? item : item?.id) ?? id;

/** The lines that a call names: its `lineItems`, or the one line of its `price`; `undefined` when it names none. */
export function callLines(call: {
  lineItems?: readonly LineItemInput[];
  price?: LineItemPrice;
  lineItemId?: string;
  item?: string | LineItemDefinition | LineItemDefinitionInput | DiscountLineItem;
  quantity?: number;
}): PreparedCartLine[] | undefined {
  if (call.lineItems?.length) {
    return call.lineItems.map((l) => ({lineItemId: lineItemIdOf(l.lineItemId, l.item, l.id), quantity: l.quantity ?? 1, price: l.price}));
  }
  if (call.price === undefined) return undefined;
  return [{lineItemId: lineItemIdOf(call.lineItemId, call.item), quantity: call.quantity ?? 1, price: call.price}];
}

/**
 * Builds the `cart` prepared-mandate check for `requirePayment`, `openCheckout`, or a cart-opening `emitCharge`,
 * deriving `acceptedProcessors` from the configured provider and forwarding every explicitly passed cart constraint.
 * Throws `TypeError` under client signing for a line that names a `priceId`.
 */
export function cartCheckFor(
  client: LaneClient,
  call: {
    resource: string;
    sub: string;
    tool?: string;
    argsHash?: string;
    contractHash?: string;
    lines?: readonly PreparedCartLine[];
    budgetCents?: number;
    predictedBudgetCents?: number;
    description?: string;
    requiredBuyerFields?: readonly BuyerField[];
    cartExtensions?: JsonExtensions;
    expiresInSeconds?: number;
  },
): (mandate: UnsignedMandate) => string | undefined {
  if (client.clientSigning && call.lines?.some((l) => l.price === undefined)) throw new TypeError(UNSIGNABLE_PRICE_ID);
  const acceptedProcessors = client.provider.keys ? [client.provider.keys.issuer] : undefined;
  return (m) =>
    cartMandateMismatch(m, {
      resource: call.resource,
      sub: call.sub,
      toolName: call.tool ?? '',
      argsHash: call.argsHash ?? '',
      ...(call.contractHash ? {contractHash: call.contractHash} : {}),
      ...(call.lines ? {lines: call.lines} : {}),
      ...(call.budgetCents !== undefined ? {budgetCents: call.budgetCents} : {}),
      ...(call.predictedBudgetCents !== undefined ? {predictedBudgetCents: call.predictedBudgetCents} : {}),
      ...(call.description !== undefined ? {description: call.description} : {}),
      ...(acceptedProcessors ? {acceptedProcessors} : {}),
      ...(call.requiredBuyerFields ? {requiredBuyerFields: call.requiredBuyerFields} : {}),
      cartExtensions: call.cartExtensions,
      ...(call.expiresInSeconds !== undefined ? {expiresInSeconds: call.expiresInSeconds} : {}),
    });
}

/**
 * Checks that every wallet payment method option names the approval tool of a configured wallet of the client.
 * Throws `WireError` otherwise.
 */
export function assertWalletPaymentMethods(
  methods: readonly SupportedPaymentMethodDescriptor[],
  wallets: readonly Provider[],
): void {
  for (const [i, m] of methods.entries()) {
    if (m.method === 'wallet' && !wallets.some((w) => w.wallet?.approvalMcpTool === m.tool)) {
      throw new WireError(`supported_payment_methods[${i}].wallet.tool is not the approval tool of a wallet of this client`);
    }
  }
}

/**
 * Answers the handoff for the agent of a `payment_required` answer, with the tool arguments added back. Throws
 * `WireError` for a wallet option that names the approval tool of no wallet of the client.
 */
export function handoffOf(p: Parameters<typeof requiredOf>[0], args: unknown, wallets: readonly Provider[]): CheckoutHandoffPayload {
  const {requested_buyer_fields, accepted_processors, supported_payment_methods, next_step, ...head} = requiredOf(p);
  assertWalletPaymentMethods(supported_payment_methods, wallets);
  return {
    ...head,
    arguments: args,
    ...(requested_buyer_fields ? {requested_buyer_fields} : {}),
    accepted_processors,
    supported_payment_methods,
    next_step,
  };
}
