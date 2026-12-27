/**
 * @file The `mcp_payments.ledger.v1` channel of the quote surface: each call in plain types, with the wire codec kept here.
 */

import {fromJson, toJson, type JsonValue, type MessageInitShape} from '@bufbuild/protobuf';
import {ValueSchema, type Value} from '@bufbuild/protobuf/wkt';
import {createClient, type Client} from '@connectrpc/connect';
import {
  QuoteLedgerService,
  Scope,
  type Completed as CompletedMessage,
  type LineInputSchema,
  type PaymentRequired as PaymentRequiredMessage,
  type Price as PriceMessage,
  type QuoteView,
  type Refusal as RefusalMessage,
} from '@getonlane/mcp-payments-proto/ledger/v1';
import {assertSafeHandoffUrl} from '../lib/proto.js';
import {resolveEnvCredentials, sandboxCredentials, type RequestHeaders} from './auth.js';
import {channelFor, laneApiErrorOf} from './connect.js';
import {LANE_PROCESSOR, checkProvider, type Provider} from './providers.js';

/** The price of one line: fixed or recurring per unit, metered by usage, or variable up to an estimate. */
export type LedgerPrice =
  | {fixed: number}
  | {metered: {unit: string; rateCents: number; estimateUnits: number}}
  | {variable: {estimateCents: number}}
  | {recurring: {cents: number; frequency: 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'ANNUALLY'; expectedCents?: number}};
/** One line as the merchant shows it to the buyer. */
export type LedgerLine = {title: string; description?: string; quantity?: number; price: LedgerPrice};
/** A quote as the processor reports it. */
export type LedgerView = {quoteId: string; checkoutId: string | null; state: string; items: {key: string; title: string; state: string; quantity: number | null; cents: number}[]; limitCents: number; owedCents: number; earmarkedCents: number; started: boolean};
/** One reserved unit of a line. */
export type LedgerUnit = {unitId: string; key: string; unitKey: string; title: string; price: LedgerPrice | null; version: number; totalCents: number};
/** A refusal with its code and optional detail. */
export type LedgerRefused = {status: 'refused'; code: string; detail?: unknown};
/** The buyer must approve the named revision at `approvalUrl`. */
export type LedgerPaymentRequired = {status: 'payment_required'; checkoutId: string; revision: number; approvalUrl: string; requestedBudgetCents: number};
/** The unit was finished before; the answer carries the stored output. */
export type LedgerCompleted = {status: 'completed'; orderId: string; proofHash: string; output: unknown; outputStored: boolean};
/** Another call holds the line or the budget; retry after `retryAfterMs`. */
export type LedgerRetry = {status: 'in_progress' | 'busy'; retryAfterMs: number};
/** The units that this call may charge and finish. */
export type LedgerReserved = {status: 'reserved'; checkoutId: string; scope: 'call' | 'checkout'; owner: string; units: LedgerUnit[]};
/** Every answer of a reserve. */
export type LedgerReserveAnswer = LedgerReserved | LedgerPaymentRequired | LedgerRetry | LedgerCompleted | {status: 'declined'} | LedgerRefused;
/** Every answer of a charge. */
export type LedgerChargeAnswer =
  | {status: 'set'; version: number; totalCents: number; leftCents: number}
  | {status: 'budget_exhausted'; leftCents: number; then: LedgerPaymentRequired | LedgerRetry | LedgerRefused | null}
  | LedgerCompleted
  | LedgerRefused;
/** Every answer of a finish. */
export type LedgerFinishAnswer = {status: 'finished'; billedCents: number; receiptJws: string} | LedgerCompleted | LedgerRefused;
/** Every answer of a close or a cancel. */
export type LedgerEnded = {status: 'closed'; checkoutId: string; orderId: string; capturedCents: number; confirmationJws: string} | {status: 'closing'; checkoutId: string; retryAfterMs: number} | LedgerRefused;
/** The end user a call acts for. */
export type LedgerCaller = {sub: string};

/** The calls of the quote surface on the processor. */
export type LedgerChannel = {
  put(caller: LedgerCaller, quoteId: string, key: string, line: LedgerLine | null): Promise<{refused: LedgerRefused | LedgerCompleted | null; view: LedgerView}>;
  view(caller: LedgerCaller, quoteId: string): Promise<LedgerView>;
  reserve(caller: LedgerCaller, quoteId: string, token: string, spec: {keys?: string[]; unitKey?: string; budgetCents?: number; scope: 'call' | 'checkout'}): Promise<LedgerReserveAnswer>;
  charge(caller: LedgerCaller, checkoutId: string, unitId: string, owner: string, amount: {cents: number} | {usage: number}): Promise<LedgerChargeAnswer>;
  finish(caller: LedgerCaller, checkoutId: string, owner: string, items: {unitId: string; version: number}[], proofHash: string, output: unknown): Promise<LedgerFinishAnswer>;
  release(caller: LedgerCaller, checkoutId: string, owner: string, unitIds: string[]): Promise<void>;
  end(caller: LedgerCaller, quoteId: string, how: 'close' | 'cancel'): Promise<LedgerEnded>;
  cancelSubscription(caller: LedgerCaller, checkoutId: string, lineItemId: string): Promise<{status: 'cancelled'} | LedgerRefused>;
};

/** The credentials, processor and transport of a ledger channel. */
export type LedgerChannelOptions = {clientId?: string; clientSecret?: string; provider?: Provider; resource?: URL; headers?: RequestHeaders; fetchImpl?: typeof fetch};

const n = (v: bigint) => Number(v);
const jsonOf = (v: Value | undefined): unknown => (v ? toJson(ValueSchema, v) : null);

const lineMessage = (l: LedgerLine): MessageInitShape<typeof LineInputSchema> => {
  const shown = {title: l.title, ...(l.description === undefined ? {} : {description: l.description})};
  const p = l.price;
  if ('fixed' in p) return {...shown, quantity: BigInt(l.quantity ?? 1), price: {kind: {case: 'fixed', value: {amountCents: BigInt(p.fixed * (l.quantity ?? 1))}}}};
  if ('recurring' in p)
    return {
      ...shown,
      quantity: BigInt(l.quantity ?? 1),
      price: {kind: {case: 'recurring', value: {amountCents: BigInt(p.recurring.cents), frequency: p.recurring.frequency, ...(p.recurring.expectedCents === undefined ? {} : {expectedCents: BigInt(p.recurring.expectedCents)})}}},
    };
  if ('metered' in p)
    return {...shown, quantity: 1n, price: {kind: {case: 'metered', value: {unit: p.metered.unit, unitPriceCents: BigInt(p.metered.rateCents), perUnits: 1n, estimatedUnits: String(p.metered.estimateUnits)}}}};
  return {...shown, quantity: 1n, price: {kind: {case: 'variable', value: {estimateCents: BigInt(p.variable.estimateCents)}}}};
};

const priceOf = (p: PriceMessage | undefined): LedgerPrice | null => {
  const k = p?.kind;
  switch (k?.case) {
    case 'fixed':
      return {fixed: n(k.value.amountCents)};
    case 'recurring':
      return {recurring: {cents: n(k.value.amountCents), frequency: k.value.frequency as 'MONTHLY', ...(k.value.expectedCents === undefined ? {} : {expectedCents: n(k.value.expectedCents)})}};
    case 'metered':
      return {metered: {unit: k.value.unit, rateCents: n(k.value.unitPriceCents), estimateUnits: Number(k.value.estimatedUnits)}};
    case 'variable':
      return {variable: {estimateCents: n(k.value.estimateCents)}};
    default:
      return null;
  }
};

const viewOf = (v: QuoteView | undefined, quoteId: string): LedgerView => ({
  quoteId,
  checkoutId: v?.checkoutId ?? null,
  state: v?.state ?? 'empty',
  items: (v?.items ?? []).map((i) => ({key: i.key, title: i.title, state: i.state, quantity: i.quantity > 0n ? n(i.quantity) : null, cents: n(i.cents)})),
  limitCents: v ? n(v.limitCents) : 0,
  owedCents: v ? n(v.owedCents) : 0,
  earmarkedCents: v ? n(v.earmarkedCents) : 0,
  started: v?.started ?? false,
});

const refused = (r: RefusalMessage): LedgerRefused => ({status: 'refused', code: r.code, ...(r.detail ? {detail: jsonOf(r.detail)} : {})});
const paymentRequired = (p: PaymentRequiredMessage): LedgerPaymentRequired => {
  assertSafeHandoffUrl(p.approvalUrl, 'approval_url');
  return {status: 'payment_required', checkoutId: p.checkoutId, revision: p.revision, approvalUrl: p.approvalUrl, requestedBudgetCents: n(p.requestedBudgetCents)};
};
const completed = (c: CompletedMessage): LedgerCompleted => ({status: 'completed', orderId: c.orderId, proofHash: c.proofHash, output: jsonOf(c.output), outputStored: c.outputStored});
const noAnswer: LedgerRefused = {status: 'refused', code: 'no_answer'};

function guarded<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) =>
        (v as (...a: unknown[]) => Promise<unknown>).apply(target, args).catch((e: unknown) => {
          throw laneApiErrorOf(e);
        });
    },
  });
}

/** Answers the sandbox guest key binding when Lane sandbox credentials and default auth headers are in use, else null. */
export function ledgerSandboxGuest(
  o: LedgerChannelOptions = {},
): {clientId: string; clientSecret: string; resourceHref: string} | null {
  const provider = o.provider ?? LANE_PROCESSOR;
  const credentials = resolveEnvCredentials({
    ...(o.clientId !== undefined ? {clientId: o.clientId} : {}),
    ...(o.clientSecret !== undefined ? {clientSecret: o.clientSecret} : {}),
  });
  const resourceHref = (o.resource ?? new URL('/sandbox/mcp', checkProvider(provider, 'provider', 'processor').baseUrl)).href;
  const {clientId, clientSecret} = credentials;
  const eligible =
    provider === LANE_PROCESSOR &&
    typeof o.headers !== 'function' &&
    !Object.keys(o.headers ?? {}).some((name) => name.trim().toLowerCase() === 'authorization') &&
    sandboxCredentials(clientId, clientSecret);
  return eligible && clientId && clientSecret ? {clientId, clientSecret, resourceHref} : null;
}

/** Answers the ledger channel of the processor `provider`, `LANE_PROCESSOR` by default. */
export function ledgerChannel(o: LedgerChannelOptions = {}): LedgerChannel {
  const credentials = resolveEnvCredentials({...(o.clientId !== undefined ? {clientId: o.clientId} : {}), ...(o.clientSecret !== undefined ? {clientSecret: o.clientSecret} : {})});
  const transport = channelFor(o.provider ?? LANE_PROCESSOR, {...credentials, ...(o.resource ? {resource: o.resource} : {}), ...(o.headers ? {headers: o.headers} : {}), ...(o.fetchImpl ? {fetchImpl: o.fetchImpl} : {})});
  const rpc: Client<typeof QuoteLedgerService> = guarded(createClient(QuoteLedgerService, transport));
  return {
    async put(caller, quoteId, key, line) {
      const a = await rpc.putLine({caller, quoteId, key, change: line ? {case: 'line', value: lineMessage(line)} : {case: 'remove', value: true}});
      const r = a.result;
      return {refused: r.case === 'refused' ? refused(r.value) : r.case === 'completed' ? completed(r.value) : null, view: viewOf(a.quote, quoteId)};
    },
    async view(caller, quoteId) {
      return viewOf((await rpc.getQuote({caller, quoteId})).quote, quoteId);
    },
    async reserve(caller, quoteId, token, spec) {
      const r = (
        await rpc.reserve({
          caller,
          quoteId,
          token,
          keys: spec.keys ?? [],
          ...(spec.unitKey === undefined ? {} : {unitKey: spec.unitKey}),
          ...(spec.budgetCents === undefined ? {} : {budgetCents: BigInt(spec.budgetCents), renewable: true}),
          scope: spec.scope === 'checkout' ? Scope.CHECKOUT : Scope.CALL,
        })
      ).result;
      switch (r.case) {
        case 'reserved':
          return {
            status: 'reserved',
            checkoutId: r.value.checkoutId,
            scope: r.value.scope === Scope.CHECKOUT ? 'checkout' : 'call',
            owner: r.value.owner,
            units: r.value.units.map((u) => ({unitId: u.unitId, key: u.key, unitKey: u.unitKey, title: u.title, price: priceOf(u.price), version: u.version, totalCents: n(u.totalCents)})),
          };
        case 'paymentRequired':
          return paymentRequired(r.value);
        case 'inProgress':
          return {status: 'in_progress', retryAfterMs: n(r.value.retryAfterMs)};
        case 'busy':
          return {status: 'busy', retryAfterMs: n(r.value.retryAfterMs)};
        case 'completed':
          return completed(r.value);
        case 'declined':
          return {status: 'declined'};
        case 'refused':
          return refused(r.value);
        default:
          return noAnswer;
      }
    },
    async charge(caller, checkoutId, unitId, owner, amount) {
      const value = 'cents' in amount ? {case: 'cents' as const, value: BigInt(amount.cents)} : {case: 'usage' as const, value: String(amount.usage)};
      const r = (await rpc.charge({caller, checkoutId, unitId, owner, amount: value})).result;
      switch (r.case) {
        case 'set':
          return {status: 'set', version: r.value.version, totalCents: n(r.value.totalCents), leftCents: n(r.value.leftCents)};
        case 'budgetExhausted': {
          const t = r.value.then;
          const then = t.case === 'paymentRequired' ? paymentRequired(t.value) : t.case === 'busy' ? {status: 'busy' as const, retryAfterMs: n(t.value.retryAfterMs)} : t.case === 'refused' ? refused(t.value) : null;
          return {status: 'budget_exhausted', leftCents: n(r.value.leftCents), then};
        }
        case 'completed':
          return completed(r.value);
        case 'refused':
          return refused(r.value);
        default:
          return noAnswer;
      }
    },
    async finish(caller, checkoutId, owner, items, proofHash, output) {
      const r = (await rpc.finish({caller, checkoutId, owner, items, proofHash, output: fromJson(ValueSchema, output as JsonValue)})).result;
      if (r.case === 'finished') return {status: 'finished', billedCents: n(r.value.billedCents), receiptJws: r.value.receiptJws};
      if (r.case === 'completed') return completed(r.value);
      return r.case === 'refused' ? refused(r.value) : noAnswer;
    },
    async release(caller, checkoutId, owner, unitIds) {
      if (unitIds.length > 0) await rpc.release({caller, checkoutId, owner, unitIds});
    },
    async end(caller, quoteId, how) {
      const r = (how === 'close' ? await rpc.closeQuote({caller, quoteId}) : await rpc.cancelQuote({caller, quoteId})).result;
      if (r.case === 'closed') return {status: 'closed', checkoutId: r.value.checkoutId, orderId: r.value.orderId, capturedCents: n(r.value.capturedCents), confirmationJws: r.value.confirmationJws};
      if (r.case === 'closing') return {status: 'closing', checkoutId: r.value.checkoutId, retryAfterMs: n(r.value.retryAfterMs)};
      return r.case === 'refused' ? refused(r.value) : noAnswer;
    },
    async cancelSubscription(caller, checkoutId, lineItemId) {
      const r = (await rpc.cancelSubscription({caller, checkoutId, lineItemId})).result;
      return r.case === 'cancelled' ? {status: 'cancelled'} : r.case === 'refused' ? refused(r.value) : noAnswer;
    },
  };
}
