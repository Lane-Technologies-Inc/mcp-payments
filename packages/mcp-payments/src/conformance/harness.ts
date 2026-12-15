/**
 * @file Shared execution harness, failure/skip error classes, report summarizer, and JWS mandate fixtures used
 * across all split conformance and smoke modules.
 */

import type {Transport} from '@connectrpc/connect';
import {VariablePrice, type LineItem} from '../line-items/prices.js';
import {CURRENCY} from '../definitions.js';
import type {LaneKeyPair} from '../lib/crypto.js';
import {refusalCodeCodec} from '../lib/proto.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import type {keySigner} from '../signer/signers.js';
import type {processorClients} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import type {ConformanceCheck, ConformanceOptions, ConformanceReport} from './specs.js';

/** A response in the wire form: its `outcome` member. */
export type Outcome = {outcome: {case: string | undefined; value?: unknown}};

/** A service client whose methods take and answer any message. */
export type Plainly = Record<string, (request: unknown) => Promise<Outcome>>;

/** Shared runtime context passed to every domain conformance module. */
export type ConformanceContext = {
  readonly provider: Provider;
  readonly options: ConformanceOptions;
  readonly resource: URL | undefined;
  readonly merchantResource: URL;
  readonly processorIssuer: string;
  readonly firstSigningKey: LaneKeyPair | undefined;
  readonly signer: ReturnType<typeof keySigner> | undefined;
  readonly transport: Transport;
  readonly activeDeclared: ReadonlySet<string>;
  readonly run: string;
  readonly raw: Record<string, Plainly>;
  readonly rpc: ReturnType<typeof processorClients>;
  readonly shouldInclude: (needs: readonly string[]) => boolean;
};

/** Canonical zero-filled SHA-256 hex digest used as a deterministic conformance `args_hash`. */
export const ARGS_HASH = '0'.repeat(64);

/** Synthetic caller identity shared by conformance requests. */
export const CALLER = {sub: 'conformance-buyer', clientResource: 'https://conformance.example/agent'};

/** Protobuf `Actor` wrapper around `CALLER`. */
export const CALLER_ACTOR = {type: {case: 'caller' as const, value: CALLER}};

/** The failure of one check, whose message is the detail of its result. */
export class CheckFailed extends Error {}

/** One check skipped because an optional capability of a declared service answered `Unimplemented`. */
export class CheckUnsupported extends Error {}

/** Asserts `ok` or throws `CheckFailed(detail)`. */
export const expectThat = (ok: boolean, detail: string): void => {
  if (!ok) throw new CheckFailed(detail);
};

/** Formats a protobuf `Outcome` as its `case` string or `refusal:<code>`. */
export const caseOf = (res: Outcome): string => {
  if (res.outcome.case !== 'refusal') return String(res.outcome.case);
  const raw = (res.outcome.value as {code: number | string}).code;
  const code = typeof raw === 'number' ? refusalCodeCodec.fromProto(raw, 'refusal.code') : raw;
  return `refusal:${code}`;
};

/** Executes one named check when every required service is declared, classifying failures and unsupported skips. */
export async function runCheck(
  name: string,
  needs: readonly string[],
  declared: ReadonlySet<string>,
  run: () => Promise<void>,
): Promise<ConformanceCheck> {
  const missing = needs.filter((s) => !declared.has(s));
  if (missing.length > 0) return {name, status: 'unsupported', detail: `the processor does not declare ${missing.join(', ')}`};
  try {
    await run();
    return {name, status: 'passed'};
  } catch (err) {
    if (err instanceof CheckUnsupported) return {name, status: 'unsupported', detail: err.message};
    return {
      name,
      status: 'failed',
      detail: err instanceof CheckFailed ? err.message : err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }
}

/** Summarizes a list of `ConformanceCheck` results into a `ConformanceReport`. */
export function summarizeChecks(checks: readonly ConformanceCheck[], services: readonly string[]): ConformanceReport {
  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  const unsupported = checks.filter((c) => c.status === 'unsupported').length;
  return {
    ok: failed === 0 && passed > 0,
    passed,
    failed,
    unsupported,
    services,
    checks,
  };
}

/** Builds and signs a canonical `CartMandate` compact JWS for conformance tests. */
export async function signedCartMandate(
  merchantKey: LaneKeyPair,
  input: {
    checkoutId: string;
    resource: URL;
    processorIssuer: string;
    quoteCents?: number;
    maximumTotalCents?: number;
    predictedBudgetCents?: number;
    description?: string;
    cartHashOverride?: string;
    lineItems?: readonly LineItem[];
  },
): Promise<{cart: CartMandate; jws: string}> {
  const now = Math.floor(Date.now() / 1000);
  const quoteCents = input.quoteCents ?? 500;
  const lineItems: readonly LineItem[] =
    input.lineItems !== undefined
      ? input.lineItems
      : [
          {
            id: 'conformance-usage',
            version: 1,
            title: 'Conformance usage',
            quantity: 1,
            price: new VariablePrice({billing_terms: 'per unit', quote_cents: quoteCents}),
          },
        ];
  const maximumTotalCents = input.maximumTotalCents ?? quoteCents;
  const predictedBudgetCents = input.predictedBudgetCents ?? maximumTotalCents;
  const toolCall = {tool_name: 'conformance_tool', args_hash: ARGS_HASH};
  const cartHash =
    input.cartHashOverride ??
    computeCartHash({
      resource: input.resource.href,
      checkoutId: input.checkoutId,
      sessionOwner: CALLER.sub,
      toolCall,
      lineItems,
      maximumTotalCents,
      predictedBudgetCents,
      ...(input.description !== undefined ? {description: input.description} : {}),
      acceptedProcessors: [input.processorIssuer],
    });
  const cart = new CartMandate({
    iss: input.resource.href,
    sub: CALLER.sub,
    jti: `cm_${input.checkoutId}_${maximumTotalCents}`,
    iat: now,
    exp: now + 900,
    checkout_id: input.checkoutId,
    cart_hash: cartHash,
    tool_call: toolCall,
    line_items: lineItems,
    maximum_total_cents: maximumTotalCents,
    predicted_budget_cents: predictedBudgetCents,
    ...(input.description !== undefined ? {description: input.description} : {}),
    currency: CURRENCY,
    accepted_processors: [input.processorIssuer],
  });
  const jws = await signJws(merchantKey, cart);
  return {cart, jws};
}

/** Builds and signs a wallet `OpenPaymentMandate` compact JWS for conformance tests. */
export async function signedOpenPaymentMandate(
  walletKey: LaneKeyPair,
  input: {
    checkoutId: string;
    processorIssuer: string;
    merchantResource: URL;
    cartHash: string;
    mandateJti: string;
    budgetCents: number;
  },
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signJws(walletKey, {
    jwtType: 'ap2+payment-mandate+jwt',
    toJwtClaims: () => ({
      vct: 'mandate.payment.open.1',
      iss: 'https://conformance-wallet.example',
      sub: CALLER.sub,
      aud: input.processorIssuer,
      jti: input.mandateJti,
      iat: now,
      exp: now + 900,
      checkout_id: input.checkoutId,
      constraints: {
        'payment.budget': {max: input.budgetCents, currency: CURRENCY},
        'payment.allowed_payees': {allowed: [input.merchantResource.href]},
        'payment.reference': {conditional_transaction_id: input.cartHash},
      },
    }),
  });
}
