/**
 * @file The quote surface: `lane.fromContext(ctx).quote(id?)` and `lane.paidTool` on the quote ledger.
 */

import {randomUuidWeb} from '../lib/web-crypto.js';
import {computeProofHash} from '../checkout/delivery.js';
import type {CallerIdentity, ResolveCaller} from '../checkout/identities.js';
import {normalizeToolResult, type McpToolResult, type ToolReturn} from '../lib/common.js';
import {stableJson} from '../lib/json.js';
import type {RequestHeaders} from '../transport/auth.js';
import {
  ledgerChannel,
  ledgerSandboxGuest,
  type LedgerChannel,
  type LedgerCompleted,
  type LedgerEnded,
  type LedgerPaymentRequired,
  type LedgerPrice,
  type LedgerRefused,
  type LedgerReserveAnswer,
  type LedgerRetry,
  type LedgerView,
} from '../transport/ledger.js';
import type {Provider} from '../transport/providers.js';
import {argsHash} from './base.js';
import {GUEST_REF, GuestCaller, SANDBOX_TRY, requestMeta, type GuestScope} from './guest.js';
import {mcpCallId} from './variable-paid-tool.js';

/** The processor-signed evidence of one billed call. */
export type Receipt = {checkout_id: string; proof_hash: string; billed_cents: number; receipt_jws: string};
/** What a paid call answers the agent. */
export type AgentAnswer =
  | {status: 'ok'; output: unknown; receipt: Receipt | null}
  | {status: 'partial'; output: unknown; billed_cents: number; payment_required: AgentAnswer | null; reserved?: true}
  | {status: 'payment_required'; checkout_id: string; revision: number; approval_url: string; requested_budget_cents: number}
  | {status: 'in_progress'; retry_after_ms: number}
  | {status: 'busy'; retry_after_ms: number}
  | {status: 'completed'; order_id: string; proof_hash: string; output: unknown; output_stored: boolean}
  | {status: 'declined'; isError: true}
  | {status: 'error'; isError: true; error: string; detail?: unknown};

/** A fixed price per unit, in integer cents. */
export type FixedPrice = Extract<LedgerPrice, {fixed: number}>;
/** A price per unit of usage, with an estimate of the usage. */
export type MeteredPrice = Extract<LedgerPrice, {metered: unknown}>;
/** A price that the work sets, with an estimate and no maximum. */
export type VariablePrice = Extract<LedgerPrice, {variable: unknown}>;
/** A price per period; the first period bills as a fixed line. */
export type RecurringPrice = Extract<LedgerPrice, {recurring: unknown}>;
/** Every price kind of a line. */
export type ToolPrice = LedgerPrice;
/** A price accepted by `paidTool`: non-negative integer cents (shorthand for `{fixed}`) or a structured `ToolPrice`. */
export type PaidToolPrice = number | ToolPrice;
/** One line of a quote, named by `key`. */
export type QuoteLine = {key: string; title: string; description?: string; price: ToolPrice; quantity?: number};
/** The buyer-visible fields of a `paidTool` line, without `key` or `price`. */
export type PaidToolLine = Omit<QuoteLine, 'key' | 'price'>;
/** Maps integer-cent shorthand `number` to `FixedPrice`, preserving structured `ToolPrice` variants. */
type NormalizedPrice<P extends PaidToolPrice> = P extends number ? FixedPrice : Exclude<P, number>;
/** One line of a quote as the processor reports it. */
export type QuoteItem = LedgerView['items'][number];
/** A refusal that blocks the handle that received it. */
export type Refusal = {code: string; result: AgentAnswer};
/** A quote and the refusal of its handle, if any. */
export type QuoteSnapshot = {quoteId: string; checkoutId: string | null; state: string; items: QuoteItem[]; limitCents: number; owedCents: number; refused: Refusal | null};
/** A quote without its lines, with what is earmarked and whether a job is started. */
export type QuoteStatus = Omit<QuoteSnapshot, 'items'> & {earmarkedCents: number; started: boolean};
/** Whether a charge fits the grant, and the cents left. */
export type Charged = {admitted: boolean; leftCents: number};
/** One reserved line of a paid call. */
export type PaidLine = {unitId: string; key: string; unitKey: string; title: string; price: ToolPrice | null; totalCents: number};
/** What every paid call receives. */
type PaidBase = {caller: CallerIdentity; checkoutId: string; lines: PaidLine[]; release(key: string): void};
/** What a paid call receives, with `charge` only for metered and variable lines. */
export type Paid<P extends ToolPrice = ToolPrice> = [P] extends [FixedPrice | RecurringPrice]
  ? PaidBase
  : [P] extends [MeteredPrice]
    ? PaidBase & {charge(total: {usage: number}, key?: string): Promise<Charged>}
    : [P] extends [VariablePrice]
      ? PaidBase & {charge(totalCents: number, key?: string): Promise<Charged>}
      : PaidBase & {charge(total: number | {usage: number}, key: string): Promise<Charged>};
/** Which lines `deliver` reserves, the unit and budget of a rated line, and whether it closes after. */
export type DeliverOptions = {close?: boolean; lines?: string[]; unit?: string; budgetCents?: number};
/** Whether `start` reserved the lines of the quote. */
export type Started = {ok: true; checkoutId: string} | {ok: false; result: AgentAnswer};
/** The answer of a close or a cancel. */
export type Ended = LedgerEnded;
/** The answer of a subscription cancel. */
export type CancelledSubscription = {status: 'cancelled'} | LedgerRefused;

/** One quote of one caller. A refused change never throws; it stays on the handle. */
export type QuoteHandle = {
  put(line: QuoteLine): Promise<QuoteSnapshot>;
  remove(key: string): Promise<QuoteSnapshot>;
  items(): Promise<QuoteSnapshot>;
  status(): Promise<QuoteStatus>;
  start(): Promise<Started>;
  deliver<P extends ToolPrice = ToolPrice>(work: (paid: Paid<P>) => ToolReturn | Promise<ToolReturn>, options?: DeliverOptions): Promise<AgentAnswer>;
  close(): Promise<Ended>;
  cancel(): Promise<Ended>;
};

/** The quotes and subscriptions of the caller of one MCP request. */
export type CallerQuotes = {
  caller(): Promise<CallerIdentity | null>;
  /**
   * Answers a handle to a named quote of this caller, or to the caller's single default cart (`cart@default`) when
   * `quoteId` is omitted. The default cart is disjoint from the shared rated-tool quote (`paid@variable`).
   */
  quote(quoteId?: string): QuoteHandle;
  cancelSubscription(options: {checkoutId: string; lineItemId: string}): Promise<CancelledSubscription>;
};

/** A paid tool: its name, its price, the line the buyer sees, and the unit of a rated call. */
export type PaidToolDefinition<Args, P extends PaidToolPrice = ToolPrice> = {
  name: string;
  title?: string;
  description?: string;
  price: P | ((args: Args) => P & (number | FixedPrice | RecurringPrice));
  line?: PaidToolLine | ((args: Args) => PaidToolLine);
  unit?: (args: Args) => string;
};

/** The credentials, processor and caller resolution of the quote surface. */
export type LaneQuotesConfig<Ctx> = {
  clientId?: string;
  clientSecret?: string;
  provider?: Provider;
  resource?: URL;
  headers?: RequestHeaders;
  fetchImpl?: typeof fetch;
  resolveCaller?: ResolveCaller<Ctx>;
  resolveCallId?: (ctx: Ctx) => string | undefined;
  variableBudget?: {maximumTotalCents: number};
};

/** The sandbox overload adds a guest helper while keeping the one-argument `ResolveCaller` contract. */
type SandboxQuotesConfig<Ctx> = Omit<LaneQuotesConfig<Ctx>, 'resolveCaller'> & {
  resolveCaller: (
    ctx: Ctx,
    lane: Pick<LanePayments<Ctx>, 'guestCaller'>,
  ) => CallerIdentity | GuestCaller | null | undefined | Promise<CallerIdentity | GuestCaller | null | undefined>;
};

/** The merchant object of the quote surface. */
export type LanePayments<Ctx> = {
  fromContext(ctx: Ctx): CallerQuotes;
  guestCaller(): GuestCaller | null;
  paidTool<Args, P extends PaidToolPrice>(definition: PaidToolDefinition<Args, P>, handler: (args: Args, paid: Paid<NormalizedPrice<P>>) => ToolReturn | Promise<ToolReturn>): (args: Args, ctx: Ctx) => Promise<McpToolResult>;
  release(ctx: Ctx): Promise<Ended>;
};

const SHARED_QUOTE = 'paid@variable';
const DEFAULT_CART_QUOTE = 'cart@default';
const DEFAULT_BUDGET_CENTS = 1000;
const GUEST_REF_TTL_MS = 15 * 60_000;

const err = (error: string, detail?: unknown): AgentAnswer => ({status: 'error', isError: true, error, ...(detail === undefined ? {} : {detail})});
const isRated = (p: ToolPrice | null) => p !== null && ('metered' in p || 'variable' in p);
const expectedCentsOf = (p: ToolPrice): number =>
  'fixed' in p ? p.fixed : 'recurring' in p ? p.recurring.cents : 'metered' in p ? p.metered.rateCents * p.metered.estimateUnits : p.variable.estimateCents;

/** Answers the MCP tool result of an agent answer: the output when it is ok, else the answer as JSON. */
export function agentResult(answer: AgentAnswer): McpToolResult {
  if (answer.status === 'ok') return normalizeToolResult(answer.output as ToolReturn);
  return {
    content: [{type: 'text', text: JSON.stringify(answer)}],
    structuredContent: answer as unknown as Record<string, unknown>,
    ...(answer.status === 'error' || answer.status === 'declined' ? {isError: true} : {}),
  };
}

function answerOf(a: LedgerPaymentRequired | LedgerRetry | LedgerCompleted | LedgerRefused | {status: 'declined'}): AgentAnswer {
  switch (a.status) {
    case 'payment_required':
      return {status: 'payment_required', checkout_id: a.checkoutId, revision: a.revision, approval_url: a.approvalUrl, requested_budget_cents: a.requestedBudgetCents};
    case 'in_progress':
    case 'busy':
      return {status: a.status, retry_after_ms: a.retryAfterMs};
    case 'completed':
      return {status: 'completed', order_id: a.orderId, proof_hash: a.proofHash, output: a.output, output_stored: a.outputStored};
    case 'declined':
      return {status: 'declined', isError: true};
    default:
      return err(a.code, a.detail);
  }
}

const proofOf = (result: McpToolResult) => computeProofHash({content: result.content, structuredContent: (result.structuredContent ?? null) as never});

/** Internal checkout-identity and close-receipt guard for guest continuations and `SANDBOX_TRY`. */
type DeliverGuard = {
  expectedCheckoutId?: string;
  mismatchCode: string;
  mismatchDetail: string;
  requireExpectedOnReserve?: boolean;
  onClosed?: (orderId: string) => void;
};

/** Internal quote handle exposing guarded delivery for `paidTool`. */
type InternalQuoteHandle = QuoteHandle & {
  deliverGuarded<P extends ToolPrice = ToolPrice>(
    work: (paid: Paid<P>) => ToolReturn | Promise<ToolReturn>,
    options: DeliverOptions,
    guard?: DeliverGuard,
  ): Promise<AgentAnswer>;
};

function quoteHandle(ledger: LedgerChannel, callerOf: () => Promise<CallerIdentity | null>, quoteId: string): InternalQuoteHandle {
  let refusal: Refusal | null = null;
  const refuse = (code: string, detail?: unknown): Refusal => (refusal ??= {code, result: err(code, detail)});
  const whoOf = async () => {
    const c = await callerOf();
    return c ? {sub: c.sub} : null;
  };
  const snapshotOf = (v: LedgerView | null): QuoteSnapshot =>
    v ? {quoteId, checkoutId: v.checkoutId, state: v.state, items: v.items, limitCents: v.limitCents, owedCents: v.owedCents, refused: refusal} : {quoteId, checkoutId: null, state: 'empty', items: [], limitCents: 0, owedCents: 0, refused: refusal};
  const view = async () => {
    const who = await whoOf();
    return who ? ledger.view(who, quoteId) : null;
  };
  const change = async (key: string, line: QuoteLine | null): Promise<QuoteSnapshot> => {
    const who = await whoOf();
    if (!who) {
      refuse('caller_unauthenticated');
      return snapshotOf(null);
    }
    const a = await ledger.put(who, quoteId, key, line);
    if (a.refused?.status === 'refused') refuse(a.refused.code === 'in_progress' ? 'line_in_progress' : a.refused.code, a.refused.detail);
    else if (a.refused) refusal ??= {code: 'completed', result: answerOf(a.refused)};
    return snapshotOf(a.view);
  };
  const end = async (how: 'close' | 'cancel'): Promise<Ended> => {
    const who = await whoOf();
    return who ? ledger.end(who, quoteId, how) : {status: 'refused', code: 'caller_unauthenticated'};
  };
  const deliverGuarded = async <P extends ToolPrice>(
    work: (paid: Paid<P>) => ToolReturn | Promise<ToolReturn>,
    o: DeliverOptions = {},
    guard?: DeliverGuard,
  ): Promise<AgentAnswer> => {
    if (refusal) return refusal.result;
    const caller = await callerOf();
    if (!caller) return err('caller_unauthenticated');
    const who = {sub: caller.sub};
    const started = (await ledger.view(who, quoteId)).started;
    const r: LedgerReserveAnswer = await ledger.reserve(who, quoteId, randomUuidWeb(), {
      ...(o.lines ? {keys: o.lines} : {}),
      ...(o.unit === undefined ? {} : {unitKey: o.unit}),
      ...(o.budgetCents === undefined ? {} : {budgetCents: o.budgetCents}),
      scope: started ? 'checkout' : 'call',
    });
    if (r.status === 'payment_required') {
      if (guard?.expectedCheckoutId !== undefined && r.checkoutId !== guard.expectedCheckoutId) {
        return err(guard.mismatchCode, guard.mismatchDetail);
      }
      return answerOf(r);
    }
    if (r.status !== 'reserved') return answerOf(r);
    const {checkoutId, owner, units} = r;
    const callScope = r.scope === 'call';
    const totals = new Map(units.map((u) => [u.unitId, u.totalCents]));
    const versions = new Map(units.map((u) => [u.unitId, u.version]));
    const released = new Set<string>();
    const releaseAll = () => (callScope ? ledger.release(who, checkoutId, owner, units.map((u) => u.unitId)) : Promise.resolve());
    if (guard?.expectedCheckoutId !== undefined && checkoutId !== guard.expectedCheckoutId) {
      await releaseAll();
      return err(guard.mismatchCode, guard.mismatchDetail);
    }
    if (guard?.requireExpectedOnReserve && guard.expectedCheckoutId === undefined) {
      await releaseAll();
      return err('environment_mismatch', 'try requires approval of the original sandbox checkout');
    }
    let shortfall: AgentAnswer | null = null;
    const charge = async (total: number | {usage: number}, key?: string): Promise<Charged> => {
      const rated = units.filter((u) => isRated(u.price) && (key === undefined || u.key === key));
      if (rated.length !== 1) throw new TypeError(key === undefined ? 'charge needs a key when the quote has no single metered or variable line' : `line ${key} takes no charge`);
      const unit = rated[0]!;
      const metered = unit.price !== null && 'metered' in unit.price;
      if (metered !== (typeof total !== 'number')) throw new TypeError(`line ${unit.key} takes ${metered ? '{usage}' : 'cents'}`);
      const s = await ledger.charge(who, checkoutId, unit.unitId, owner, typeof total === 'number' ? {cents: total} : total);
      if (s.status === 'set') {
        totals.set(unit.unitId, s.totalCents);
        versions.set(unit.unitId, s.version);
        return {admitted: true, leftCents: s.leftCents};
      }
      if (s.status === 'budget_exhausted') {
        shortfall = s.then ? answerOf(s.then) : err('budget_exhausted');
        return {admitted: false, leftCents: s.leftCents};
      }
      shortfall = answerOf(s);
      return {admitted: false, leftCents: 0};
    };
    const lines: PaidLine[] = units.map(({version: _, ...u}) => u);
    const paid = {caller, checkoutId, lines, charge, release: (key: string) => void released.add(key)} as unknown as Paid<P>;
    let result: McpToolResult;
    try {
      result = normalizeToolResult(await work(paid));
    } catch (e) {
      await releaseAll();
      throw e;
    }
    if (result.isError) {
      await releaseAll();
      return err('tool_error', result.structuredContent ?? result.content);
    }
    const output = result.structuredContent ?? result.content;
    await ledger.release(who, checkoutId, owner, units.filter((u) => released.has(u.key)).map((u) => u.unitId));
    const finishing = units.filter((u) => !released.has(u.key));
    const billable = finishing.filter((u) => !isRated(u.price) || totals.get(u.unitId)! > 0 || !shortfall);
    const short = (billed: number, kept: boolean): AgentAnswer => ({status: 'partial', output, billed_cents: billed, payment_required: shortfall, ...(kept ? {reserved: true as const} : {})});
    if (!callScope && shortfall) return short(0, true);
    await ledger.release(who, checkoutId, owner, finishing.filter((u) => !billable.includes(u)).map((u) => u.unitId));
    if (billable.length === 0) return shortfall ? short(0, false) : {status: 'ok', output: result, receipt: null};
    const proofHash = await proofOf(result);
    const fin = await ledger.finish(who, checkoutId, owner, billable.map((u) => ({unitId: u.unitId, version: versions.get(u.unitId)!})), proofHash, result);
    if (fin.status !== 'finished') return answerOf(fin);
    if (o.close) {
      const closed = await end('close');
      if (closed.status === 'closed') guard?.onClosed?.(closed.orderId);
    }
    if (shortfall) return short(fin.billedCents, false);
    return {status: 'ok', output: result, receipt: {checkout_id: checkoutId, proof_hash: proofHash, billed_cents: fin.billedCents, receipt_jws: fin.receiptJws}};
  };
  return {
    put: (line) => change(line.key, line),
    remove: (key) => change(key, null),
    items: async () => snapshotOf(await view()),
    async status() {
      const v = await view();
      const {items: _, ...s} = snapshotOf(v);
      return {...s, earmarkedCents: v?.earmarkedCents ?? 0, started: v?.started ?? false};
    },
    async start() {
      if (refusal) return {ok: false, result: refusal.result};
      const who = await whoOf();
      if (!who) return {ok: false, result: err('caller_unauthenticated')};
      const r = await ledger.reserve(who, quoteId, randomUuidWeb(), {scope: 'checkout'});
      return r.status === 'reserved' ? {ok: true, checkoutId: r.checkoutId} : {ok: false, result: answerOf(r)};
    },
    deliver: (work, o) => deliverGuarded(work, o),
    deliverGuarded,
    close: () => end('close'),
    cancel: () => end('cancel'),
  };
}

const lineKeyOf = async (name: string, l: Omit<QuoteLine, 'key'>): Promise<string> =>
  `${name}:${(await computeProofHash(stableJson({title: l.title, description: l.description ?? null, quantity: l.quantity ?? 1, price: l.price}))).slice(7, 39)}`;

function resolveQuoteId(quoteId: string | undefined): string {
  if (quoteId === undefined) return DEFAULT_CART_QUOTE;
  const trimmed = typeof quoteId === 'string' ? quoteId.trim() : '';
  if (trimmed === '') throw new TypeError('quote() requires a non-empty quoteId');
  return trimmed;
}

function normalizeToolPrice(raw: PaidToolPrice, toolName: string): ToolPrice {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new RangeError(`paid tool "${toolName}" price in cents must be a safe non-negative integer`);
    }
    return {fixed: raw};
  }
  return raw;
}

function resolveShownLine<Args, P extends PaidToolPrice>(def: PaidToolDefinition<Args, P>, args: Args): PaidToolLine {
  const baseLine = typeof def.line === 'function' ? def.line(args) : def.line;
  if (baseLine) {
    return {
      title: baseLine.title,
      ...(baseLine.description !== undefined
        ? {description: baseLine.description}
        : def.description !== undefined
          ? {description: def.description}
          : {}),
      ...(baseLine.quantity !== undefined ? {quantity: baseLine.quantity} : {}),
    };
  }
  return {
    title: def.title ?? def.name,
    ...(def.description !== undefined ? {description: def.description} : {}),
  };
}

/** Builds the merchant object of the quote surface. */
export function createLanePayments<Ctx = unknown>(config: SandboxQuotesConfig<Ctx>): LanePayments<Ctx>;
export function createLanePayments<Ctx = unknown>(config?: LaneQuotesConfig<Ctx>): LanePayments<Ctx>;
export function createLanePayments<Ctx = unknown>(config: LaneQuotesConfig<Ctx> | SandboxQuotesConfig<Ctx> = {}): LanePayments<Ctx> {
  const channelOptions = {
    ...(config.clientId !== undefined ? {clientId: config.clientId} : {}),
    ...(config.clientSecret !== undefined ? {clientSecret: config.clientSecret} : {}),
    ...(config.provider ? {provider: config.provider} : {}),
    ...(config.resource ? {resource: config.resource} : {}),
    ...(config.headers ? {headers: config.headers} : {}),
    ...(config.fetchImpl ? {fetchImpl: config.fetchImpl} : {}),
  };
  const ledger = ledgerChannel(channelOptions);
  const callIdOf = config.resolveCallId ?? mcpCallId;
  const budgetCents = config.variableBudget?.maximumTotalCents ?? DEFAULT_BUDGET_CENTS;
  let floor = Infinity;

  const sandboxGuest = ledgerSandboxGuest(channelOptions);
  const makeGuest = sandboxGuest
    ? () => new GuestCaller(sandboxGuest.clientSecret, sandboxGuest.clientId, sandboxGuest.resourceHref)
    : undefined;
  let activeGuest: GuestCaller | undefined;
  const guestCaller = (): GuestCaller | null => {
    if (!makeGuest) return null;
    return (activeGuest ??= makeGuest());
  };
  const helpers = Object.freeze({guestCaller});
  const rawResolve = config.resolveCaller;
  const resolveRawCaller: ((ctx: Ctx) => ReturnType<SandboxQuotesConfig<Ctx>['resolveCaller']>) | undefined = rawResolve
    ? rawResolve.length >= 2
      ? (ctx) => (rawResolve as SandboxQuotesConfig<Ctx>['resolveCaller'])(ctx, helpers)
      : (ctx) => (rawResolve as ResolveCaller<Ctx>)(ctx)
    : undefined;

  const callerFor = (ctx: Ctx) => {
    let resolved: Promise<CallerIdentity | null> | null = null;
    return () =>
      (resolved ??= Promise.resolve(resolveRawCaller?.(ctx)).then((c) => (c instanceof GuestCaller || !c?.sub ? null : c)));
  };

  const fromContext = (ctx: Ctx): CallerQuotes => {
    const caller = callerFor(ctx);
    return {
      caller,
      quote: (quoteId?: string) => quoteHandle(ledger, caller, resolveQuoteId(quoteId)),
      async cancelSubscription({checkoutId, lineItemId}) {
        const c = await caller();
        return c ? ledger.cancelSubscription({sub: c.sub}, checkoutId, lineItemId) : {status: 'refused', code: 'caller_unauthenticated'};
      },
    };
  };

  const guardTry = <Args>(run: (args: Args, ctx: Ctx) => Promise<McpToolResult>, enabled: boolean) => {
    return async (args: Args, ctx: Ctx): Promise<McpToolResult> => {
      if (!enabled && requestMeta(ctx)[SANDBOX_TRY] !== undefined) {
        return agentResult(err('environment_mismatch', 'try requires a fixed-price paid tool with sandbox credentials'));
      }
      return run(args, ctx);
    };
  };

  return {
    fromContext,
    guestCaller,
    release: (ctx) => fromContext(ctx).quote(SHARED_QUOTE).close(),
    paidTool<Args, P extends PaidToolPrice>(
      def: PaidToolDefinition<Args, P>,
      handler: (args: Args, paid: Paid<NormalizedPrice<P>>) => ToolReturn | Promise<ToolReturn>,
    ) {
      if (typeof def.price === 'number') normalizeToolPrice(def.price, def.name);
      const staticPrice = typeof def.price === 'object' && def.price !== null ? (def.price as ToolPrice) : null;
      const fixed = staticPrice === null || 'fixed' in staticPrice || 'recurring' in staticPrice;
      const staticRecurring = staticPrice !== null && 'recurring' in staticPrice;
      if (!fixed && staticPrice !== null) floor = Math.min(floor, Math.max(1, expectedCentsOf(staticPrice)));
      return guardTry(async (args: Args, ctx: Ctx): Promise<McpToolResult> => {
        const meta = requestMeta(ctx);
        const trial = meta[SANDBOX_TRY] === true;
        const retry = trial ? meta['lane/checkoutId'] : undefined;
        const rawCaller = await resolveRawCaller?.(ctx);
        const isOwnGuest = rawCaller instanceof GuestCaller && rawCaller === activeGuest;
        const shown = resolveShownLine(def, args);
        const price = normalizeToolPrice(typeof def.price === 'function' ? def.price(args) : def.price, def.name);
        const isFixedPrice = 'fixed' in price;
        if (trial && !isFixedPrice) {
          return agentResult(err('environment_mismatch', 'try requires a fixed-price paid tool with sandbox credentials'));
        }
        const key = await lineKeyOf(def.name, {...shown, price});
        let guest: GuestScope | undefined;
        let callerIdentity: CallerIdentity | null = null;
        if (isOwnGuest) {
          if (!isFixedPrice) return agentResult(err('caller_unauthenticated'));
          const guestQuoteId = `${def.name}:${await argsHash(args)}`;
          const scoped = await rawCaller.scope(meta[GUEST_REF], guestQuoteId, key);
          if (scoped === null || (retry !== undefined && retry !== scoped.checkoutId)) {
            return agentResult(err('caller_unauthenticated', 'Invalid or expired guest checkout reference'));
          }
          guest = scoped;
          callerIdentity = scoped.caller;
        } else if (!(rawCaller instanceof GuestCaller) && rawCaller?.sub) {
          callerIdentity = rawCaller;
        }
        if (!callerIdentity) return agentResult(err('caller_unauthenticated'));
        let unit: string | undefined;
        if (!fixed) {
          const rawUnit = def.unit?.(args) ?? callIdOf(ctx);
          const trimmed = typeof rawUnit === 'string' ? rawUnit.trim() : '';
          if (trimmed === '') {
            throw Object.assign(
              new TypeError(
                `paid tool "${def.name}" requires a non-empty call id or unit so a retry bills once: use a sessionful MCP transport, pass resolveCallId to createLanePayments, or pass unit to paidTool returning an id that the client repeats on a retry`,
              ),
              {code: 'invalid_request' as const},
            );
          }
          unit = trimmed;
        }
        const resolvedCaller = async () => callerIdentity;
        const quote = quoteHandle(ledger, resolvedCaller, fixed ? key : SHARED_QUOTE);
        const put = await quote.put({...shown, price, key});
        if (put.refused) {
          if (guest?.checkoutId !== undefined && put.refused.result.status === 'completed' && put.refused.result.order_id !== `ord_${guest.checkoutId}`) {
            return agentResult(err('caller_unauthenticated', 'Invalid or expired guest checkout reference'));
          }
          return agentResult(put.refused.result);
        }
        if (guest?.checkoutId !== undefined && put.checkoutId !== null && put.checkoutId !== guest.checkoutId) {
          return agentResult(err('caller_unauthenticated', 'Invalid or expired guest checkout reference'));
        }
        let closedOrderId: string | undefined;
        const expectedCheckoutId =
          guest?.checkoutId !== undefined
            ? guest.checkoutId
            : typeof retry === 'string'
              ? retry
              : undefined;
        const guard: DeliverGuard | undefined =
          guest?.checkoutId !== undefined
            ? {
                expectedCheckoutId: guest.checkoutId,
                mismatchCode: 'caller_unauthenticated',
                mismatchDetail: 'Invalid or expired guest checkout reference',
                requireExpectedOnReserve: trial,
                onClosed: (orderId) => {
                  closedOrderId = orderId;
                },
              }
            : trial
              ? {
                  ...(expectedCheckoutId !== undefined ? {expectedCheckoutId} : {}),
                  mismatchCode: 'quote_changed',
                  mismatchDetail: 'Expected the original sandbox checkout',
                  requireExpectedOnReserve: true,
                  onClosed: (orderId) => {
                    closedOrderId = orderId;
                  },
                }
              : undefined;
        const answer = await quote.deliverGuarded<NormalizedPrice<P>>(
          (paid) => handler(args, paid),
          {lines: [key], close: fixed, ...(unit === undefined ? {} : {unit, budgetCents})},
          guard,
        );
        if (!fixed && answer.status === 'ok') {
          const s = await quote.status();
          if (s.state === 'open' && s.limitCents - s.owedCents < floor) await quote.close();
        }
        if (answer.status === 'payment_required' && (guest || trial)) {
          const guestRef = guest
            ? guest.checkoutId !== undefined
              ? guest.ref
              : await guest.sign({checkoutId: answer.checkout_id, expiresAt: new Date(Date.now() + GUEST_REF_TTL_MS).toISOString()})
            : undefined;
          const out = agentResult(answer);
          return {
            ...out,
            _meta: {
              ...(guestRef ? {[GUEST_REF]: guestRef} : {}),
              ...(trial ? {[SANDBOX_TRY]: {checkout_id: answer.checkout_id, approval_url: answer.approval_url}} : {}),
            },
          };
        }
        const out = agentResult(answer);
        if (trial && answer.status === 'ok' && answer.receipt) {
          const cid = answer.receipt.checkout_id;
          return {
            ...out,
            _meta: {
              ...out._meta,
              [SANDBOX_TRY]: {checkout_id: cid, order_id: closedOrderId ?? `ord_${cid}`},
            },
          };
        }
        return out;
      }, fixed && !staticRecurring && Boolean(makeGuest));
    },
  };
}
