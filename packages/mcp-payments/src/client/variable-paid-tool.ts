/**
 * @file The metered and variable forms of `lane.paidTool`: every such paid tool of one `LanePayments` shares one cart
 * per caller (`SharedCart`), which the buyer approves once with a budget. Each call draws its charges on the lines of
 * its tool, each with the proof hash of the call. Built only from `freezeQuote`, `openCheckout`, `emitCharge`,
 * `updatePricing` and `close`.
 */

import {randomUUID} from 'node:crypto';
import type {LineTool} from '../checkout/handoff.js';
import type {CallerIdentity} from '../checkout/identities.js';
import {computeProofHash} from '../checkout/delivery.js';
import {normalizeToolResult, type McpToolResult, type ToolReturn} from '../lib/common.js';
import type {JsonValue} from '../lib/json.js';
import type {LineItemDefinition, LineItemDefinitionInput, LineItemInput} from '../line-items/line-items.js';
import {computeRatedChargeBounds, type MeteredPrice, type OpenPrice, type VariableUnitRate} from '../line-items/prices.js';
import {argsHash, callerOf, deriveActor, mandateGraph, okRefused, type ActingCaller} from './base.js';
import type {CallerClient} from './clients.js';
import {freezeQuote, openCheckout, type QuoteNotAdmitted} from './freeze-checkout.js';
import {PaidCheckout, PaymentNotAdmitted, closeWithRetry} from './quote.js';
import type {CancelCheckoutResult, CloseCheckoutResult} from './settlement.js';

/** The budget of the shared cart that every metered and variable paid tool of a `LanePayments` draws on. */
export type VariableBudget = {
  /**
   * The name of the shared cart, 1 to 64 letters, digits, `_` or `-`; its quote id is `paid@<name>`. Two
   * `LanePayments` of one merchant with different paid tool sets need different names. Default: `shared`.
   */
  name?: string;
  /** The budget that the buyer approves, in integer cents. Default: 1000. */
  maximumTotalCents?: number;
  /** How long the buyer has to approve the cart, in seconds. Default: the CartMandate lifetime of Lane. */
  expiresInSeconds?: number;
};

const DEFAULT_BUDGET_CENTS = 1_000;
const DEFAULT_CART_NAME = 'shared';
const CART_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The units of one call of a metered tool: a fixed unit count with no report, or a most that the handler reports up to. */
type MeteredPerCall =
  | {price: MeteredPrice; unitsPerCall: number | string; maxUnitsPerCall?: never}
  | {price: MeteredPrice; maxUnitsPerCall: number | string; unitsPerCall?: never};

/** A variable tool takes its most per call from `price.variable(..., {maxCentsPerCharge})`. */
type OpenPerCall = {price: OpenPrice; unitsPerCall?: never; maxUnitsPerCall?: never};

/**
 * The definition of a metered or variable paid tool: the listed tool whose contract hash its lines bind, the price of
 * its line, an optional catalog or inline `item`, and an optional `callFee`. A `price.metered` price takes
 * `unitsPerCall` (every call bills that many units, with no report) or `maxUnitsPerCall` (the handler reports units);
 * a `price.variable` price bills what the handler reports in cents, up to its `maxCentsPerCharge`. A `callFee` is a
 * `price.metered` price in the unit `call`: it adds a second line, `<line id>:call`, that bills 1 call on every call.
 */
export type VariablePaidToolDefinition = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  item?: string | LineItemDefinition | LineItemDefinitionInput;
  callFee?: MeteredPrice;
  supportedPaymentMethods?: never;
  requiredBuyerFields?: never;
} & (MeteredPerCall | OpenPerCall);

/** What a call bills: `units` of a metered line or `cents` of a variable line, on `line` (default: the usage line of the tool). */
export type VariableCharge = ({units: number | string; cents?: never} | {cents: number; units?: never}) & {line?: string};

/** What a variable paid tool handler receives beside the arguments: the caller, the shared checkout, what is left of the budget, and `charge`. */
export type VariablePaidToolCall = {
  readonly caller: CallerIdentity;
  /** The authorized shared checkout of the caller, which every variable paid tool of this `LanePayments` draws on. */
  readonly quote: PaidCheckout;
  readonly quoteId: string;
  readonly checkoutId: string;
  /** What the budget still admits before this call, in integer cents. */
  readonly remainingCents: number;
  /**
   * Reports what this call bills; the wrapper bills it after the handler succeeds. A later report for the same line
   * replaces it. Throws `TypeError` for `units` on a variable line or `cents` on a metered line.
   */
  charge(amount: VariableCharge): void;
  /**
   * Sets the evidence of this call, `sha256:<64 lowercase hex>` from `computeProofHash`, for example of a booking
   * reference. Default: the proof hash of the tool output. Every charge of the call carries it.
   */
  evidence(proofHash: string): void;
};

/** The handler of a variable paid tool: runs only once the shared checkout covers the most this call costs. */
export type VariablePaidToolHandler<Args> = (args: Args, call: VariablePaidToolCall) => Promise<ToolReturn> | ToolReturn;

/** One line of the shared cart: the tool it pays for, its line item, its rate, and what one call bills on it. */
type SharedLine = {
  readonly id: string;
  readonly input: LineItemInput;
  readonly rate?: VariableUnitRate;
  readonly units?: string;
  readonly maxCents: number;
};

/** One paid tool of the shared cart: its name, its contract hash and its lines, keyed by line item id, its usage line first. */
export type SharedTool = {
  readonly name: string;
  readonly contractHash: string;
  readonly lines: ReadonlyMap<string, SharedLine>;
};

const ratedCents = (units: string, rate: VariableUnitRate): number => computeRatedChargeBounds(units, rate).defaultCents;

const minCents = (tool: SharedTool): number =>
  [...tool.lines.values()].reduce((sum, l) => sum + (l.units !== undefined && l.rate ? ratedCents(l.units, l.rate) : 0), 0);

const maxCents = (tool: SharedTool): number => [...tool.lines.values()].reduce((sum, l) => sum + l.maxCents, 0);

/**
 * Answers the `SharedTool` of `definition` with its contract hash. Throws `TypeError` for units per call on a variable
 * price, a metered price without units per call, and a call fee that is not metered in the unit `call`.
 */
export function sharedToolOf(definition: VariablePaidToolDefinition, contractHash: string): SharedTool {
  const {name, price, item, callFee} = definition;
  const id = item === undefined ? `tool:${name}` : typeof item === 'string' ? item : item.id;
  const input: LineItemInput = item === undefined ? {id, title: name, price} : {item, price};
  if ('maxCentsPerCall' in definition) throw new TypeError(`paid tool "${name}" takes its most per call from price.variable maxCentsPerCharge`);
  const lines = new Map<string, SharedLine>();
  if (price.rate) {
    const {unitsPerCall, maxUnitsPerCall} = definition;
    if ((unitsPerCall === undefined) === (maxUnitsPerCall === undefined)) {
      throw new TypeError(`paid tool "${name}" with a price.metered price needs exactly one of unitsPerCall and maxUnitsPerCall`);
    }
    const units = String(unitsPerCall ?? maxUnitsPerCall);
    const most = ratedCents(units, price.rate);
    lines.set(id, {id, input, rate: price.rate, ...(unitsPerCall !== undefined ? {units} : {}), maxCents: most});
  } else if (price.open) {
    if (definition.unitsPerCall !== undefined || definition.maxUnitsPerCall !== undefined) {
      throw new TypeError(`paid tool "${name}" takes unitsPerCall or maxUnitsPerCall only with a price.metered price`);
    }
    lines.set(id, {id, input, maxCents: price.open.max_cents_per_charge});
  } else {
    throw new TypeError(`paid tool "${name}" takes a price.metered or price.variable price`);
  }
  if (callFee !== undefined) {
    if (callFee.rate?.unit !== 'call') throw new TypeError(`paid tool "${name}" takes a callFee only as a price.metered price in the unit "call"`);
    const feeId = `${id}:call`;
    lines.set(feeId, {id: feeId, input: {id: feeId, title: `${name} call fee`, price: callFee}, rate: callFee.rate, units: '1', maxCents: ratedCents('1', callFee.rate)});
  }
  return {name, contractHash, lines};
}

/**
 * The shared cart of the metered and variable paid tools of one `LanePayments`: one quote per caller, `quoteId`, with one
 * variable line per tool line, each bound to the contract hash of its tool, under one budget.
 */
export class SharedCart {
  readonly #tools = new Map<string, SharedTool>();
  readonly #running = new Map<string, Promise<void>>();
  readonly #budgetCents: number;
  readonly #expiresInSeconds?: number;
  /** The quote id of the cart of every caller, `paid@<name>`. Lane keys a quote by its id and its caller. */
  readonly quoteId: string;

  constructor(budget: VariableBudget = {}) {
    const cents = budget.maximumTotalCents ?? DEFAULT_BUDGET_CENTS;
    if (!Number.isSafeInteger(cents) || cents < 1) throw new TypeError('createLanePayments takes variableBudget.maximumTotalCents as positive integer cents');
    const name = budget.name ?? DEFAULT_CART_NAME;
    if (!CART_NAME.test(name)) throw new TypeError('createLanePayments takes variableBudget.name as 1 to 64 letters, digits, _ or -');
    this.#budgetCents = cents;
    this.quoteId = `paid@${name}`;
    if (budget.expiresInSeconds !== undefined) this.#expiresInSeconds = budget.expiresInSeconds;
  }

  get budgetCents(): number {
    return this.#budgetCents;
  }

  /** Adds `tool`. Throws `TypeError` for a tool name or line item id that the cart holds, or a most per call over the budget. */
  add(tool: SharedTool): void {
    if (this.#tools.has(tool.name)) throw new TypeError(`paid tool "${tool.name}" is already registered`);
    const held = new Set([...this.#tools.values()].flatMap((t) => [...t.lines.keys()]));
    const repeat = [...tool.lines.keys()].find((id) => held.has(id));
    if (repeat !== undefined) throw new TypeError(`paid tool "${tool.name}" repeats the line item "${repeat}" of another variable paid tool`);
    if (maxCents(tool) > this.#budgetCents) {
      throw new TypeError(`paid tool "${tool.name}" can cost ${maxCents(tool)} cents per call, more than variableBudget.maximumTotalCents (${this.#budgetCents})`);
    }
    this.#tools.set(tool.name, tool);
  }

  /** The lines and line tools of the cart, in the order of their line item ids. */
  terms(): {lineItems: LineItemInput[]; lineTools: LineTool[]} {
    const bound = [...this.#tools.values()]
      .flatMap((t) => [...t.lines.values()].map((l) => ({line: l, tool: t})))
      .sort((a, b) => (a.line.id < b.line.id ? -1 : 1));
    return {
      lineItems: bound.map((b) => b.line.input),
      lineTools: bound.map((b) => ({lineItemId: b.line.id, tool: b.tool.name, contractHash: b.tool.contractHash})),
    };
  }

  /** The least budget a call can still use: below it the checkout closes. At least 1 cent. */
  floorCents(): number {
    return Math.max(1, Math.min(...[...this.#tools.values()].map(minCents)));
  }

  /** Runs `call` once every earlier call of the caller `sub` on this cart in this process has settled. */
  async serially<T>(sub: string, call: () => Promise<T>): Promise<T> {
    const run = (this.#running.get(sub) ?? Promise.resolve()).then(call);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#running.set(sub, settled);
    try {
      return await run;
    } finally {
      if (this.#running.get(sub) === settled) this.#running.delete(sub);
    }
  }

  /** Freezes the shared cart of the caller of `on`, with a new checkout when the old one is closed or stale. */
  freeze(on: ActingCaller) {
    const {lineItems, lineTools} = this.terms();
    return freezeQuote(
      on,
      this.quoteId,
      {lineItems, maximumTotalCents: this.#budgetCents, ...(this.#expiresInSeconds !== undefined ? {expiresInSeconds: this.#expiresInSeconds} : {}), newCheckout: true},
      undefined,
      lineTools,
    );
  }
}

/**
 * Closes the shared checkout of the caller of `client` with a receipt, or cancels it while it awaits approval. Answers
 * `checkout_not_approved` when the caller has no open shared checkout.
 */
export async function releaseShared(client: CallerClient, cart: SharedCart): Promise<CloseCheckoutResult | CancelCheckoutResult> {
  const quote = client.quote(cart.quoteId);
  const status = await quote.status();
  if (status.status === 'authorized') return closeWithRetry(quote, {});
  if (status.status === 'awaiting_approval' && status.checkout) return quote.cancel({reason: 'released'});
  return okRefused('checkout_not_approved', 'the caller has no open shared checkout');
}

const RETRIES = 2;
const PROOF_HASH = /^sha256:[0-9a-f]{64}$/;

async function openShared<Args>(
  client: CallerClient,
  on: ActingCaller,
  cart: SharedCart,
  tool: SharedTool,
  args: Args,
): Promise<PaidCheckout | QuoteNotAdmitted> {
  for (let attempt = 0; ; attempt++) {
    const again = attempt < RETRIES;
    const frozen = await cart.freeze(on);
    if ('stage' in frozen) {
      if (again && frozen.errorCode === 'store_conflict') continue;
      if (again && (frozen.errorCode === 'quote_frozen' || frozen.errorCode === 'tool_contract_changed')) {
        await releaseShared(client, cart);
        continue;
      }
      return frozen;
    }
    const opened = await openCheckout(
      on,
      frozen.checkoutId,
      {tool: tool.name, argsHash: argsHash(args), contractHash: tool.contractHash},
      {},
      args,
      (fields) => deriveActor(client, new PaidCheckout(fields)),
    );
    if (!opened.paid) {
      if (again && opened.stage === 'refused' && opened.errorCode === 'store_conflict') continue;
      return opened;
    }
    if (again && opened.mandate.exp * 1000 <= Date.now()) {
      await closeWithRetry(opened, {});
      continue;
    }
    return opened;
  }
}

const reported = (tool: SharedTool, amount: VariableCharge): {line: SharedLine; units?: string; cents?: number} => {
  const line = amount.line !== undefined ? tool.lines.get(amount.line) : tool.lines.values().next().value;
  if (!line) throw new TypeError(`paid tool "${tool.name}" has no line "${amount.line ?? ''}"; name one of ${[...tool.lines.keys()].join(', ')}`);
  if (amount.units !== undefined) {
    if (!line.rate) throw new TypeError(`line "${line.id}" of paid tool "${tool.name}" is variable and bills cents, not units`);
    const units = String(amount.units);
    if (ratedCents(units, line.rate) > line.maxCents) throw new RangeError(`paid tool "${tool.name}" reported ${units} units, more than its most per call`);
    return {line, units};
  }
  if (line.rate) throw new TypeError(`line "${line.id}" of paid tool "${tool.name}" is metered and bills units, not cents`);
  if (!Number.isSafeInteger(amount.cents) || amount.cents < 0 || amount.cents > line.maxCents) {
    throw new RangeError(`paid tool "${tool.name}" reported ${String(amount.cents)} cents; it bills 0 to ${line.maxCents} integer cents per call`);
  }
  return {line, cents: amount.cents};
};

/**
 * Answers the MCP handler of a variable paid tool on `cart`. It freezes the shared cart of the caller (a new checkout
 * for a closed, stale or expired one, and after a closed old one for a changed cart) and checks it out: without buyer
 * approval it answers the handoff. When what the budget still admits does not cover the most this call costs, it asks
 * for a top-up of the budget on the same checkout and runs no handler. When the wallet declined that top-up, it closes
 * the checkout with what it recorded and answers the handoff of a new cart. After the handler succeeds, it bills what the
 * handler reported (or the units of `unitsPerCall`) on the lines of the tool with a key of the checkout, the line and
 * the call id, and closes the checkout once the budget cannot pay for the least call. A handler error or `isError`
 * result bills nothing and keeps the checkout open. A charge that Lane does not admit after the handler ran answers
 * the output with the answer of Lane after it. Calls of one caller on the cart run one after the other in this
 * process, from the open to the close, so a pre-check sees what an earlier call billed and a close waits for the call
 * that runs; calls of one caller on two processes are not ordered.
 */
export function variablePaidTool<Args, Ctx>(
  clientOf: (extra: Ctx) => CallerClient,
  callIdOf: (extra: Ctx) => string | undefined,
  cart: SharedCart,
  tool: SharedTool,
  handler: VariablePaidToolHandler<Args>,
): (args: Args, extra: Ctx) => Promise<McpToolResult> {
  const run = async (args: Args, extra: Ctx, client: CallerClient, on: ActingCaller): Promise<McpToolResult> => {
    let opened: PaidCheckout | QuoteNotAdmitted;
    let remainingCents: number;
    for (let attempt = 0; ; attempt++) {
      opened = await openShared(client, on, cart, tool, args);
      if (!opened.paid) return opened.response;
      const window = opened.authorization;
      const recorded = window ? window.recordedCents : (await mandateGraph(on.client, opened.checkoutId)).chargeReceipts.reduce((sum, r) => sum + r.amount_cents, 0);
      remainingCents = window ? window.remainingCents : Math.max(0, opened.mandate.constraints['payment.budget'].max - recorded);
      if (remainingCents >= maxCents(tool)) break;
      try {
        const topped = await opened.updatePricing({
          budgetCents: recorded + cart.budgetCents,
          reason: `Top up the budget of ${tool.name}`,
          idempotencyKey: `topup:${opened.mandate.jti}`,
        });
        remainingCents = topped.authorization?.remainingCents ?? remainingCents;
        break;
      } catch (err) {
        if (!(err instanceof PaymentNotAdmitted)) throw err;
        if (attempt > 0 || !('errorCode' in err.outcome) || err.outcome.errorCode !== 'top_up_declined') return err.result;
        await closeWithRetry(opened, {});
      }
    }
    const checkoutId = opened.checkoutId;

    const amounts = new Map<string, {line: SharedLine; units?: string; cents?: number}>();
    for (const line of tool.lines.values()) if (line.units !== undefined) amounts.set(line.id, {line, units: line.units});
    let evidence: string | undefined;
    const call: VariablePaidToolCall = {
      caller: opened.caller,
      quote: opened,
      quoteId: opened.quoteId,
      checkoutId,
      remainingCents,
      charge(amount) {
        const r = reported(tool, amount);
        amounts.set(r.line.id, r);
      },
      evidence(proofHash) {
        if (typeof proofHash !== 'string' || !PROOF_HASH.test(proofHash)) throw new TypeError('call.evidence takes sha256:<64 lowercase hex> from computeProofHash');
        evidence = proofHash;
      },
    };
    const output = normalizeToolResult(await handler(args, call));
    if (output.isError) return output;
    const proofHash = evidence ?? computeProofHash({content: output.content, structuredContent: (output.structuredContent ?? null) as JsonValue});

    const callId = callIdOf(extra) ?? randomUUID();
    let left: number | undefined;
    for (const {line, units, cents} of amounts.values()) {
      if (cents === 0) continue;
      try {
        const billed = await opened.emitCharge({
          lineItemId: line.id,
          idempotencyKey: `${checkoutId}:${line.id}:${callId}`,
          ...(units !== undefined ? {usage: {quantity: units, unit: line.rate!.unit}} : {amountCents: cents!}),
          proofHash,
          toolName: tool.name,
        });
        left = billed.authorization?.remainingCents ?? left;
      } catch (err) {
        if (err instanceof PaymentNotAdmitted) return {...output, content: [...output.content, ...err.result.content]};
        throw err;
      }
    }
    if (left !== undefined && left < cart.floorCents()) await closeWithRetry(opened, {});
    return output;
  };
  return async (args, extra) => {
    const client = clientOf(extra);
    const on = await callerOf(client);
    return on.ok ? cart.serially(on.caller.sub, () => run(args, extra, client, on)) : run(args, extra, client, on);
  };
}

/**
 * Answers the call id of an MCP request handler context: its session id and request id, or `undefined` without a
 * session id or a request id. A stateless transport has no session id, and its JSON-RPC ids restart for each client,
 * so the request id alone would give two conversations one charge key.
 */
export function mcpCallId(extra: unknown): string | undefined {
  if (!extra || typeof extra !== 'object') return undefined;
  const {requestId, sessionId} = extra as {requestId?: unknown; sessionId?: unknown};
  if (typeof sessionId !== 'string' || sessionId === '') return undefined;
  if (typeof requestId !== 'string' && typeof requestId !== 'number') return undefined;
  return `${sessionId}:${String(requestId)}`;
}
