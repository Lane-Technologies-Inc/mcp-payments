/**
 * @file Schema-driven execution engine for compiled JSON conformance fixtures (`CompiledConformanceScenario`),
 * resolving chained step bindings, preparing signed AP2 mandate artifacts, dispatching protobuf-JSON-validated Connect
 * RPCs, and evaluating declarative expected-output assertions.
 */

import {fromJson, toJson, type JsonValue as ProtoJsonValue, type Message} from '@bufbuild/protobuf';
import {BillingSessionSnapshot} from '../line-items/cart.js';
import {DiscountPrice, FixedPrice, RecurringPrice, VariablePrice, type LineItem} from '../line-items/prices.js';
import {DiscountLineItem, defineLineItem, lineItemHash} from '../line-items/line-items.js';
import {computeProofHash} from '../checkout/delivery.js';
import {generateLaneKeyPair, type LaneKeyPair} from '../lib/crypto.js';
import type {CartMandate} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {
  ChargeReceipt,
  DeliveryAttestationMandate,
  OrderConfirmationMandate,
  PaymentReceiptMandate,
  computeOrderChargesHash,
  computeOrderRollup,
} from '../mandates/receipts.js';
import {parseUnsignedMandates, signMandates} from '../signer/signing-hook.js';
import {LaneManagedApiError} from '../transport/connect.js';
import {
  getPath,
  resolveTemplates,
  type CompiledConformanceScenario,
  type ConformanceArtifactSpec,
  type ConformanceExpectation,
  type ConformanceFixtureDefaults,
  type ConformanceLineItemSpec,
  type ConformanceStepCondition,
} from './fixture-suite.js';
import {
  CheckFailed,
  CheckUnsupported,
  caseOf,
  expectThat,
  runCheck,
  signedCartMandate,
  signedOpenPaymentMandate,
  type ConformanceContext,
  type Outcome,
} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

/** Prepared signed `CartMandate` artifact cached inside a running conformance scenario. */
type CartArtifact = {
  readonly jws: string;
  readonly cartHash: string;
  readonly cart: CartMandate;
};

/** Prepared signed `ChargeReceipt` artifact cached inside a running conformance scenario. */
type ReceiptArtifact = {
  readonly jws: string;
  readonly id: string;
  readonly receipt: ChargeReceipt;
};

const INT_RE = /^-?\d+$/;

function valuesMatch(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (typeof expected === 'number' && typeof actual === 'string' && INT_RE.test(actual)) {
    return actual === String(expected);
  }
  if (typeof expected === 'string' && typeof actual === 'number' && INT_RE.test(expected)) {
    return String(actual) === expected;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((item, i) => valuesMatch(item, expected[i]));
  }
  if (
    actual !== null &&
    expected !== null &&
    typeof actual === 'object' &&
    typeof expected === 'object' &&
    !Array.isArray(actual) &&
    !Array.isArray(expected)
  ) {
    const aEntries = Object.entries(actual);
    const eEntries = Object.entries(expected);
    if (aEntries.length !== eEntries.length) return false;
    return eEntries.every(([k, v]) => k in actual && valuesMatch((actual as Record<string, unknown>)[k], v));
  }
  return false;
}

function toLineItem(spec: ConformanceLineItemSpec): LineItem {
  const {price} = spec;
  const parsedPrice =
    price.type === 'fixed'
      ? new FixedPrice({amount_cents: price.amountCents})
      : price.type === 'variable'
        ? new VariablePrice({
            billing_terms: price.billingTerms,
            ...(price.quoteCents !== undefined ? {quote_cents: price.quoteCents} : {}),
            ...(price.estimatedUnits !== undefined ? {estimated_units: price.estimatedUnits} : {}),
            ...(price.rate !== undefined
              ? {
                  rate: {
                    unit: price.rate.unit,
                    unit_price_cents: price.rate.unitPriceCents,
                    ...(price.rate.perUnits !== undefined ? {per_units: price.rate.perUnits} : {}),
                  },
                }
              : {}),
          })
        : price.type === 'recurring'
          ? new RecurringPrice({
              amount_cents: price.amountCents,
              frequency: price.frequency,
              ...(price.quoteCents !== undefined ? {quote_cents: price.quoteCents} : {}),
            })
          : new DiscountPrice({amount_cents: price.amountCents});
  return {
    id: spec.id,
    version: spec.version ?? 1,
    title: spec.title,
    quantity: spec.quantity ?? 1,
    ...(spec.appliesToId !== undefined ? {applies_to_id: spec.appliesToId} : {}),
    price: parsedPrice,
  };
}

function shouldRunCondition(condition: ConformanceStepCondition | undefined, ctx: ConformanceContext): boolean {
  if (condition === undefined) return true;
  if (condition === 'hasResource') return ctx.resource !== undefined;
  return (
    ctx.options.openDispute !== undefined &&
    ctx.activeDeclared.has(SERVICE_IDS.processorSession) &&
    ctx.activeDeclared.has(SERVICE_IDS.wallet)
  );
}

function evaluateExpectation(
  expectation: ConformanceExpectation,
  res: Outcome,
  responseJson: Readonly<Record<string, unknown>>,
  scope: Readonly<Record<string, unknown>>,
  methodName: string,
): string | null {
  const outcomeLabel = caseOf(res);
  const fail = (fallback: string): string =>
    expectation.failDetail !== undefined
      ? String(resolveTemplates(expectation.failDetail, {...scope, outcome: outcomeLabel, method: methodName}))
      : fallback;

  if (expectation.anyOf !== undefined) {
    const errors: string[] = [];
    for (const branch of expectation.anyOf) {
      const err = evaluateExpectation(branch, res, responseJson, scope, methodName);
      if (err === null) return null;
      errors.push(err);
    }
    return fail(`${methodName} answered ${outcomeLabel} (none of expected outcomes matched: ${errors.join('; ')})`);
  }

  if (expectation.anyOutcome && res.outcome.case === undefined) {
    return fail(`${methodName} answered no outcome`);
  }

  if (expectation.outcome !== undefined) {
    const expectedOutcome = String(resolveTemplates(expectation.outcome, scope));
    const matches = expectedOutcome.includes(':')
      ? outcomeLabel === expectedOutcome
      : res.outcome.case === expectedOutcome;
    if (!matches) {
      return fail(`${methodName} answered ${outcomeLabel}, expected ${expectedOutcome}`);
    }
  }

  if (expectation.equals !== undefined) {
    for (const [path, rawExpected] of Object.entries(expectation.equals)) {
      const expected = resolveTemplates(rawExpected, scope);
      const actual = getPath(responseJson, path);
      if (!valuesMatch(actual, expected)) {
        return fail(`${methodName} ${path} was ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
      }
    }
  }

  if (expectation.equalsIfPresent !== undefined) {
    for (const [path, rawExpected] of Object.entries(expectation.equalsIfPresent)) {
      const actual = getPath(responseJson, path);
      if (actual === undefined) continue;
      const expected = resolveTemplates(rawExpected, scope);
      if (!valuesMatch(actual, expected)) {
        return fail(`${methodName} ${path} was ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
      }
    }
  }

  for (const path of expectation.exists ?? []) {
    const actual = getPath(responseJson, path);
    if (actual === undefined || actual === null || (typeof actual === 'string' && actual.length === 0)) {
      return fail(`${methodName} ${path} was absent or empty`);
    }
  }

  for (const path of expectation.absent ?? []) {
    const actual = getPath(responseJson, path);
    if (actual !== undefined) {
      return fail(`${methodName} ${path} was present (${JSON.stringify(actual)}), expected absent`);
    }
  }

  if (expectation.length !== undefined) {
    for (const [path, expectedLength] of Object.entries(expectation.length)) {
      const actual = getPath(responseJson, path);
      if (!Array.isArray(actual) || actual.length !== expectedLength) {
        return fail(`${methodName} ${path} length was ${Array.isArray(actual) ? actual.length : 'non-array'}, expected ${expectedLength}`);
      }
    }
  }

  if (expectation.minLength !== undefined) {
    for (const [path, minLen] of Object.entries(expectation.minLength)) {
      const actual = getPath(responseJson, path);
      if (!Array.isArray(actual) || actual.length < minLen) {
        return fail(`${methodName} ${path} length was ${Array.isArray(actual) ? actual.length : 'non-array'}, expected at least ${minLen}`);
      }
    }
  }

  if (expectation.minSum !== undefined) {
    let sum = 0;
    for (const path of expectation.minSum.paths) {
      const value = Number(getPath(responseJson, path) ?? 0);
      sum += Number.isFinite(value) ? value : 0;
    }
    if (sum < expectation.minSum.min) {
      return fail(`${methodName} sum(${expectation.minSum.paths.join(' + ')}) was ${sum}, expected at least ${expectation.minSum.min}`);
    }
  }

  if (expectation.contains !== undefined) {
    for (const [path, rawMatcher] of Object.entries(expectation.contains)) {
      const actual = getPath(responseJson, path);
      const matcher = resolveTemplates(rawMatcher, scope) as Record<string, unknown>;
      const entries = Object.entries(matcher);
      const matched =
        Array.isArray(actual) &&
        actual.some((item) => entries.every(([subPath, expectedVal]) => valuesMatch(getPath(item, subPath), expectedVal)));
      if (!matched) {
        return fail(`${methodName} ${path} did not contain entry matching ${JSON.stringify(matcher)}`);
      }
    }
  }

  if (expectation.notContains !== undefined) {
    for (const [path, rawMatcher] of Object.entries(expectation.notContains)) {
      const actual = getPath(responseJson, path);
      const matcher = resolveTemplates(rawMatcher, scope) as Record<string, unknown>;
      const entries = Object.entries(matcher);
      const matched =
        Array.isArray(actual) &&
        actual.some((item) => entries.every(([subPath, expectedVal]) => valuesMatch(getPath(item, subPath), expectedVal)));
      if (matched) {
        return fail(`${methodName} ${path} unexpectedly contained entry matching ${JSON.stringify(matcher)}`);
      }
    }
  }

  for (const path of expectation.jwtParts ?? []) {
    const actual = getPath(responseJson, path);
    if (typeof actual !== 'string' || actual.split('.').length !== 3) {
      return fail(`${methodName} ${path} was not a 3-part compact JWS`);
    }
  }

  if (expectation.cartPredictedBudgetCents !== undefined) {
    const session = BillingSessionSnapshot.fromProto(res.outcome.value as Parameters<typeof BillingSessionSnapshot.fromProto>[0]);
    if (session.predictedBudgetCents !== expectation.cartPredictedBudgetCents) {
      return fail(
        `${methodName} predictedBudgetCents was ${session.predictedBudgetCents}, expected ${expectation.cartPredictedBudgetCents}`,
      );
    }
  }

  if (expectation.settlementReceiptIfPresent !== undefined) {
    const jws = getPath(responseJson, expectation.settlementReceiptIfPresent.path);
    if (typeof jws === 'string' && jws.length > 0) {
      const receipt = PaymentReceiptMandate.fromJws(jws);
      if (
        receipt.payment_status.status !== expectation.settlementReceiptIfPresent.status ||
        receipt.amount?.value !== expectation.settlementReceiptIfPresent.amountCents
      ) {
        return fail(
          `${methodName} settlement receipt did not report ${expectation.settlementReceiptIfPresent.status} for ${expectation.settlementReceiptIfPresent.amountCents} cents`,
        );
      }
    }
  }

  return null;
}

/**
 * Runs one compiled JSON conformance scenario against the target provider context, chaining step outputs and
 * prepared mandate artifacts in declaration order.
 */
export async function runFixtureScenario(
  scenario: CompiledConformanceScenario,
  defaults: ConformanceFixtureDefaults,
  ctx: ConformanceContext,
): Promise<ConformanceCheck> {
  return runCheck(scenario.name, scenario.services, ctx.activeDeclared, async () => {
    const now = Math.floor(Date.now() / 1000);
    const vars: Record<string, unknown> = {};
    const steps: Record<string, unknown> = {};
    const artifacts: Record<string, unknown> = {};
    const baseScope = (): Record<string, unknown> => ({
      run: ctx.run,
      runPadA: ctx.run.padEnd(64, 'a').slice(0, 64),
      runPadB: ctx.run.padEnd(64, 'b').slice(0, 64),
      now,
      resource: ctx.resource?.href ?? '',
      merchantResource: ctx.merchantResource.href,
      processorIssuer: ctx.processorIssuer,
      defaults,
      vars,
      steps,
      artifacts,
    });

    for (const [key, rawVal] of Object.entries(scenario.vars)) {
      vars[key] = resolveTemplates(rawVal, baseScope());
    }

    let merchantKey: LaneKeyPair | undefined;
    let walletKey: LaneKeyPair | undefined;
    const ensureMerchantKey = async (): Promise<LaneKeyPair> => {
      if (!merchantKey) {
        merchantKey = ctx.firstSigningKey ?? (await generateLaneKeyPair({kid: `conf-m-${scenario.name}-${ctx.run}`}));
      }
      return merchantKey;
    };
    const ensureWalletKey = async (): Promise<LaneKeyPair> => {
      if (!walletKey) {
        walletKey = ctx.options.walletKey ?? (await generateLaneKeyPair({kid: `conf-w-${scenario.name}-${ctx.run}`}));
      }
      return walletKey;
    };

    const prepareArtifact = async (rawSpec: ConformanceArtifactSpec): Promise<void> => {
      const spec = resolveTemplates(rawSpec, baseScope()) as ConformanceArtifactSpec;
      switch (spec.type) {
        case 'line_item_hash': {
          const item = spec.lineItem;
          const lineItem =
            item.appliesToLineItemId !== undefined
              ? new DiscountLineItem({
                  id: item.id,
                  title: item.title,
                  appliesToLineItemId: item.appliesToLineItemId,
                  ...(item.version !== undefined ? {version: item.version} : {}),
                  ...(item.description !== undefined ? {description: item.description} : {}),
                })
              : defineLineItem({
                  id: item.id,
                  title: item.title,
                  ...(item.version !== undefined ? {version: item.version} : {}),
                  ...(item.description !== undefined ? {description: item.description} : {}),
                });
          artifacts[spec.as] = lineItemHash(lineItem);
          return;
        }
        case 'proof_hash': {
          artifacts[spec.as] = computeProofHash(spec.value as Parameters<typeof computeProofHash>[0]);
          return;
        }
        case 'cart_mandate': {
          const key = await ensureMerchantKey();
          const built = await signedCartMandate(key, {
            checkoutId: spec.checkoutId,
            resource: ctx.merchantResource,
            processorIssuer: ctx.processorIssuer,
            ...(spec.quoteCents !== undefined ? {quoteCents: spec.quoteCents} : {}),
            ...(spec.maximumTotalCents !== undefined ? {maximumTotalCents: spec.maximumTotalCents} : {}),
            ...(spec.predictedBudgetCents !== undefined ? {predictedBudgetCents: spec.predictedBudgetCents} : {}),
            ...(spec.description !== undefined ? {description: spec.description} : {}),
            ...(spec.cartHashOverride !== undefined ? {cartHashOverride: spec.cartHashOverride} : {}),
            ...(spec.lineItems !== undefined ? {lineItems: spec.lineItems.map(toLineItem)} : {}),
          });
          artifacts[spec.as] = {jws: built.jws, cartHash: built.cart.cart_hash, cart: built.cart} satisfies CartArtifact;
          return;
        }
        case 'open_payment_mandate': {
          const key = await ensureWalletKey();
          const jws = await signedOpenPaymentMandate(key, {
            checkoutId: spec.checkoutId,
            processorIssuer: ctx.processorIssuer,
            merchantResource: ctx.merchantResource,
            cartHash: spec.cartHash,
            mandateJti: spec.mandateJti,
            budgetCents: spec.budgetCents,
          });
          artifacts[spec.as] = {jws};
          return;
        }
        case 'charge_receipt': {
          const key = await ensureMerchantKey();
          const receipt = new ChargeReceipt({
            iss: ctx.merchantResource.href,
            jti: spec.jti,
            iat: now,
            checkout_id: spec.checkoutId,
            payment_mandate_id: spec.paymentMandateId,
            idempotency_key: spec.idempotencyKey,
            ...(spec.lineItemId !== undefined ? {line_item_id: spec.lineItemId} : {}),
            amount_cents: spec.amountCents,
            ...(spec.usage !== undefined ? {usage: spec.usage} : {}),
            ...(spec.discountCents !== undefined ? {discount_cents: spec.discountCents} : {}),
            ...(spec.reason !== undefined ? {reason: spec.reason} : {}),
          });
          const jws = await signJws(key, receipt);
          artifacts[spec.as] = {jws, id: receipt.id, receipt} satisfies ReceiptArtifact;
          return;
        }
        case 'order_confirmation': {
          const key = await ensureMerchantKey();
          let extra: Record<string, unknown> = {};
          if (spec.rollup !== undefined) {
            const cartItems =
              spec.rollup.cartArtifact !== undefined
                ? ((artifacts[spec.rollup.cartArtifact] as CartArtifact | undefined)?.cart.line_items ?? [])
                : [];
            const receipts = spec.rollup.receiptArtifacts.map((name) => {
              const found = artifacts[name] as ReceiptArtifact | undefined;
              if (!found?.receipt) throw new CheckFailed(`missing charge_receipt artifact "${name}" for order rollup`);
              return found.receipt;
            });
            extra = computeOrderRollup(cartItems, receipts);
          } else if (spec.overrideTotals !== undefined) {
            const lineTotals = spec.overrideTotals.lineTotals.map((t) => ({
              ...(t.lineItemId !== undefined ? {line_item_id: t.lineItemId} : {}),
              gross_cents: t.grossCents,
              discount_cents: t.discountCents,
              amount_cents: t.amountCents,
              charge_count: t.chargeCount,
              charge_receipt_ids: [...t.chargeReceiptIds],
            }));
            extra = {
              final_total_cents: spec.overrideTotals.finalTotalCents,
              line_totals: lineTotals,
              charges_hash: computeOrderChargesHash({
                final_total_cents: spec.overrideTotals.finalTotalCents,
                line_totals: lineTotals,
              }),
            };
          }
          const order = new OrderConfirmationMandate({
            iss: ctx.merchantResource.href,
            iat: now,
            jti: spec.jti,
            order_id: spec.orderId,
            checkout_id: spec.checkoutId,
            cart_hash: spec.cartHash,
            payment_mandate_id: spec.paymentMandateId,
            ...(spec.proofHash !== undefined ? {proof_hash: spec.proofHash} : {}),
            ...extra,
          });
          artifacts[spec.as] = {jws: await signJws(key, order)};
          return;
        }
        case 'delivery_attestation': {
          const key = await ensureMerchantKey();
          const delivery = new DeliveryAttestationMandate({
            iss: ctx.merchantResource.href,
            iat: now,
            jti: spec.jti,
            order_id: spec.orderId,
            checkout_id: spec.checkoutId,
            cart_hash: spec.cartHash,
            proof_hash: spec.proofHash,
          });
          artifacts[spec.as] = {jws: await signJws(key, delivery)};
          return;
        }
        case 'open_dispute': {
          if (!ctx.options.openDispute) {
            throw new CheckUnsupported('openDispute callback is not configured');
          }
          artifacts[spec.as] = await ctx.options.openDispute(spec.checkoutId);
          return;
        }
      }
    };

    for (const step of scenario.steps) {
      if (!shouldRunCondition(step.fixture.when, ctx)) continue;
      for (const artifactSpec of step.fixture.prepare ?? []) {
        await prepareArtifact(artifactSpec);
      }

      const scope = baseScope();
      const requestJson = resolveTemplates(step.fixture.request, scope) as Record<string, unknown>;
      if (step.fixture.attachResource && ctx.resource !== undefined) {
        requestJson.resource = ctx.resource.href;
      }
      if (step.fixture.signRequired && ctx.signer !== undefined) {
        requestJson.clientSigning = true;
      }

      const invoke = async (jsonBody: Record<string, unknown>): Promise<Outcome> => {
        const message = fromJson(step.method.input, jsonBody as ProtoJsonValue);
        return ctx.raw[step.definition.key]![step.method.localName]!(message).catch((err: unknown) => {
          if (
            step.fixture.onUnimplemented === 'unsupported' &&
            err instanceof LaneManagedApiError &&
            err.code === 'unimplemented'
          ) {
            throw new CheckUnsupported(
              step.fixture.onUnimplementedDetail ?? `${step.method.name} answered unimplemented`,
            );
          }
          if (step.fixture.expect.anyOutcome) {
            throw new CheckFailed(
              `${step.method.name} answered ${err instanceof LaneManagedApiError ? err.code : String(err)}`,
            );
          }
          throw err;
        });
      };

      let res = await invoke(requestJson);
      if (step.fixture.signRequired && ctx.signer !== undefined && res.outcome.case === 'signingRequired') {
        const rawMandates = (res.outcome.value as {mandates: Parameters<typeof parseUnsignedMandates>[0]}).mandates;
        const prepared = parseUnsignedMandates(rawMandates, `conformance.${scenario.name}`);
        const signed = await signMandates(prepared, ctx.signer);
        res = await invoke({
          ...requestJson,
          signedMandates: signed.map((m) => ({
            kind: `MANDATE_KIND_${m.kind.toUpperCase()}`,
            jws: m.jws,
          })),
        });
      }

      const responseJson = toJson(step.method.output, res as unknown as Message, {
        alwaysEmitImplicit: true,
      }) as Record<string, unknown>;
      if (step.fixture.id !== undefined) {
        steps[step.fixture.id] = responseJson;
      }

      const failure = evaluateExpectation(step.fixture.expect, res, responseJson, baseScope(), step.method.name);
      expectThat(failure === null, failure ?? '');
    }
  });
}
