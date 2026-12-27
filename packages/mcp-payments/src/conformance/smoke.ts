/**
 * @file The smoke checks of the packaged SDK. They import the published entry points and run the SDK with no network
 * call.
 */

import type {QuoteSnapshot} from '../line-items/quote.js';
import {DiscountPrice, FixedPrice, RecurringPrice, VariablePrice, type VariableUnitRate} from '../line-items/prices.js';
import {DiscountLineItem, defineLineItem, type LaneLineItems} from '../line-items/line-items.js';
import {extractBuyerId} from '../checkout/buyer-id.js';
import {computeProofHash} from '../checkout/delivery.js';
import type {LaneIdentities} from '../checkout/identities.js';
import {createLanePayments} from '../client/create-lane-payments.js';
import type {Quote} from '../client/quote.js';
import {MERCHANT_SIGNING_JWKS_PATH} from '../definitions.js';
import {generateLaneKeyPair} from '../lib/crypto.js';
import {refusalCodeCodec, roundTripCreateCheckoutRequest} from '../lib/proto.js';
import {AP2Mandate} from '../mandates/mandate.js';
import type {ChargeUsage, ChargeUsageInput, OrderLineTotal, PaymentReceiptAmount} from '../mandates/receipts.js';
import type {SignerConfig} from '../signer/signers.js';
import {defineProvider} from '../transport/providers.js';
import {SERVICES, WALLET_SERVICES} from '../transport/services.js';
import {verifyWebhook} from '../webhooks/verify-webhook.js';
import {CheckFailed, expectThat, summarizeChecks} from './harness.js';
import type {ConformanceCheck, ConformanceReport} from './specs.js';

const PACKAGE_NAME = '@getonlane/mcp-payments';

const REMOVED_SUBPATHS: readonly string[] = [
  'catalog',
  'cli',
  'conformance',
  'core',
  'crypto',
  'dev',
  'document',
  'http',
  'identities',
  'interfaces',
  'mcp-sdk',
  'mcp-use',
  'meter',
  'models',
  'protocol',
  'store',
  'telemetry',
  'usage-context',
  'wire',
];

const REMOVED_EXPORTS: readonly string[] = [
  'BaseProducts',
  'BaseIdentities',
  'LaneProducts',
  'LaneLineItems',
  'LaneIdentities',
  'LaneSigner',
  'SelfManagedSigner',
  'MerchantConfig',
  'RecordStatus',
  'CheckoutState',
  'CartMandate',
  'productHash',
  'lineItemHash',
  'defineProduct',
  'DiscountProduct',
  'defineProviderRegistry',
  'verifyCartMandateJws',
  'verifyOtlpLogsWebhook',
  'AP2Mandate',
  'defineMandateExtension',
  'verifyChargeReceiptJws',
  'generateLaneKeyPair',
  'exportPublicJwks',
  'Ap2CryptoError',
  'defineProvider',
  'LANE_PROCESSOR',
  'LANE_WALLET',
  'FixedPrice',
  'VariablePrice',
  'RecurringPrice',
  'DiscountPrice',
];

/** An `AP2Mandate` that the smoke checks sign through a custom `SignerConfig` hook. */
class SmokeMandate extends AP2Mandate<'smoke'> {
  get kind() {
    return 'smoke' as const;
  }
  get jwtType() {
    return 'smoke+jwt';
  }
  get vct() {
    return 'smoke.1';
  }
}

function expectThrows(fn: () => unknown, match: RegExp | (new (...args: never[]) => Error), detail: string): void {
  let caught: unknown = null;
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    caught = err;
  }
  if (!threw) throw new CheckFailed(detail);
  if (match instanceof RegExp) {
    const msg = caught instanceof Error ? caught.message : String(caught);
    if (!match.test(msg)) throw new CheckFailed(`${detail} (got "${msg}")`);
    return;
  }
  if (!(caught instanceof match)) {
    throw new CheckFailed(`${detail} (got ${caught instanceof Error ? caught.name : String(caught)})`);
  }
}

async function expectRejects(
  promise: Promise<unknown>,
  match: RegExp | (new (...args: never[]) => Error),
  detail: string,
): Promise<void> {
  let caught: unknown = null;
  let threw = false;
  try {
    await promise;
  } catch (err) {
    threw = true;
    caught = err;
  }
  if (!threw) throw new CheckFailed(detail);
  if (match instanceof RegExp) {
    const msg = caught instanceof Error ? caught.message : String(caught);
    if (!match.test(msg)) throw new CheckFailed(`${detail} (got "${msg}")`);
    return;
  }
  if (!(caught instanceof match)) {
    throw new CheckFailed(`${detail} (got ${caught instanceof Error ? caught.name : String(caught)})`);
  }
}

async function runSmokeCheck(name: string, fn: () => Promise<void> | void): Promise<ConformanceCheck> {
  try {
    await fn();
    return {name, status: 'passed'};
  } catch (err) {
    return {
      name,
      status: 'failed',
      detail: err instanceof CheckFailed ? err.message : err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }
}

/** Runs the packaged SDK smoke checks (`smoke.*`) with no network calls and answers their `ConformanceReport`. */
export async function runSmokeChecks(): Promise<ConformanceReport> {
  const checks: ConformanceCheck[] = [];

  checks.push(
    await runSmokeCheck('smoke.removed_subpaths', async () => {
      const stillPresent: string[] = [];
      for (const sub of REMOVED_SUBPATHS) {
        const specifier = `${PACKAGE_NAME}/${sub}`;
        try {
          await import(specifier);
          stillPresent.push(sub);
        } catch { // best-effort: a removed subpath fails to import
          continue;
        }
      }
      expectThat(stillPresent.length === 0, `removed subpaths still resolve: ${stillPresent.join(', ')}`);
    }),
  );

  checks.push(
    await runSmokeCheck('smoke.removed_exports', async () => {
      const rootMod = (await import(PACKAGE_NAME)) as Record<string, unknown>;
      const leaked = REMOVED_EXPORTS.filter((name) => name in rootMod);
      expectThat(leaked.length === 0, `removed values are exported again: ${leaked.join(', ')}`);
    }),
  );

  checks.push(
    await runSmokeCheck('smoke.client_and_signer', async () => {
      const refuseFetch: typeof fetch = async (input) => {
        throw new Error(`the smoke check sent a request to ${String(input)}`);
      };
      const clientId = 'mcpc_smoke';
      const clientSecret = 'mcps_test_smoke';
      const resource = new URL('https://shop.example/mcp');
      const lane = createLanePayments({clientId, clientSecret, resource, fetchImpl: refuseFetch});
      expectThat(
        Object.keys(lane).sort().join(',') === 'disputes,identities,lineItems,merchant,webhooks',
        `unexpected LanePayments keys: ${Object.keys(lane).sort().join(',')}`,
      );
      const members: [LaneLineItems, LaneIdentities] = [lane.lineItems, lane.identities];
      expectThat(typeof members[0].list === 'function', 'lane.lineItems.list is not a function');
      expectThat(typeof members[1].list === 'function', 'lane.identities.list is not a function');
      expectThat(lane.capability().signing_mode === 'managed', 'default signing_mode was not managed');
      expectThrows(() => lane.capability.call({...lane} as typeof lane), TypeError, 'detached capability() did not throw TypeError');

      const ignored = createLanePayments({clientId, clientSecret, resource, fetchImpl: refuseFetch, ...({store: {}} as object)});
      expectThat(ignored.capability().signing_mode === 'managed', 'legacy store option altered signing_mode');

      const signingKeys = await generateLaneKeyPair();
      const inProcess = createLanePayments({clientId, clientSecret, resource, signingKeys, fetchImpl: refuseFetch});
      expectThat(inProcess.capability().signing_mode === 'self_managed', 'signingKeys did not enable self_managed mode');
      expectThat(typeof inProcess.lineItems.get === 'function', 'inProcess.lineItems.get is not a function');
      expectThat(typeof inProcess.identities.get === 'function', 'inProcess.identities.get is not a function');
      expectThat(!('store' in inProcess), 'inProcess exposed a store member');

      const seen: Uint8Array[] = [];
      const signer: SignerConfig = {
        kid: signingKeys.kid,
        alg: 'ES256',
        signingJwksUri: new URL(MERCHANT_SIGNING_JWKS_PATH, 'https://shop.example'),
        sign: async (data) => {
          seen.push(data);
          const signature = await crypto.subtle.sign(
            {name: 'ECDSA', hash: 'SHA-256'},
            signingKeys.privateKey as CryptoKey,
            data as Uint8Array<ArrayBuffer>,
          );
          return new Uint8Array(signature);
        },
      };
      const hooked = createLanePayments({clientId, clientSecret, resource, signer, fetchImpl: refuseFetch});
      const signed = await hooked.signMandate(new SmokeMandate({iss: resource.href, exp: Math.floor(Date.now() / 1000) + 300}));
      const verified = await AP2Mandate.verify(signed.jws!, signingKeys.publicKey, 'smoke+jwt');
      expectThat(verified.kid === signingKeys.kid, 'AP2Mandate.verify returned a different kid');
      expectThat(
        new TextDecoder().decode(seen[0]) === signed.jws!.split('.').slice(0, 2).join('.'),
        'custom signer hook did not receive exact JWS signing input',
      );
      expectThrows(() => createLanePayments({clientId, clientSecret, resource, signingKeys, signer}), /signingKeys/, 'passing both signingKeys and signer did not throw');
      expectThat(lane.capability().version === '1.0', `unexpected capability version: ${lane.capability().version}`);
      const handle = lane.as(null).quote('smoke');
      expectThat(typeof handle.freeze === 'function' && typeof handle.checkout === 'function', 'a Quote handle has no freeze or checkout');
      expectThat(!('freeze' in lane.as(null)) && !('checkout' in lane.as(null)), 'lane.as(null) exposed a second freeze or checkout');
      expectThat(!('freeze' in lane.asMerchant()), 'lane.asMerchant() exposed freeze');
      await expectRejects(verifyWebhook({rawBody: '{}', headers: {}, secret: `whsec_${'A'.repeat(32)}`}), /webhook-id/, 'verifyWebhook did not require webhook-id');
      await expectRejects(verifyWebhook({rawBody: '{}', headers: {}, secret: 'whsec_smoke'}), TypeError, 'verifyWebhook did not reject short secret');
      await expectRejects(lane.webhooks.handle({rawBody: '{}', headers: {}}), TypeError, 'webhooks.handle without secret did not reject with TypeError');
      expectThat(
        createLanePayments({resource, headers: {'x-custom-auth': 'smoke'}, fetchImpl: refuseFetch}).capability().version === '1.0',
        'createLanePayments with custom headers and no client credentials failed',
      );
      expectThrows(() => createLanePayments({clientId: '  ', clientSecret, resource}), TypeError, 'createLanePayments with blank clientId did not throw TypeError');
      expectThrows(() => createLanePayments({clientId, resource}), TypeError, 'createLanePayments without clientSecret did not throw TypeError');
      expectThrows(
        () => createLanePayments({clientId, clientSecret, resource: resource.href as unknown as URL}),
        TypeError,
        'createLanePayments with string resource did not throw TypeError',
      );
    }),
  );

  checks.push(
    await runSmokeCheck('smoke.line_items_and_pricing', async () => {
      const lineItem = defineLineItem({id: 'smoke', title: 'Smoke check'});
      expectThat(lineItem.id === 'smoke', 'defineLineItem did not preserve id');
      const promo = new DiscountLineItem({id: 'promo-smoke', title: '$1 off', appliesToLineItemId: 'smoke'});
      expectThat(promo.appliesToLineItemId === 'smoke', 'DiscountLineItem did not preserve appliesToLineItemId');
      expectThat(
        JSON.stringify(new DiscountPrice({amount_cents: -100})) === '{"type":"discount","amount_cents":-100}',
        'DiscountPrice JSON serialization mismatch',
      );
      expectThrows(() => new DiscountPrice({amount_cents: 0}), RangeError, 'DiscountPrice accepted zero');
      expectThrows(() => new DiscountPrice({amount_cents: 100}), RangeError, 'DiscountPrice accepted positive amount');
      expectThat(
        JSON.stringify(new FixedPrice({amount_cents: 500})) === '{"type":"fixed","amount_cents":500}',
        'FixedPrice JSON serialization mismatch',
      );
      const plan = new RecurringPrice({amount_cents: 300, frequency: 'MONTHLY', expected_cents: 900});
      expectThat(
        plan.expectedCents === 900 && plan.dueNowCents === 300 && new VariablePrice({billing_terms: 'per task', open: {max_cents_per_charge: 50}}).dueNowCents === 0,
        'RecurringPrice or VariablePrice totals mismatch',
      );
      const rate: VariableUnitRate = {unit: 'gpu_minute', unit_price_cents: 20};
      const rated = new VariablePrice({billing_terms: '$0.20 per GPU minute', rate: {...rate, estimated_units: '10'}});
      expectThat(
        rated.rate?.unit === 'gpu_minute' && rated.rate.unit_price_cents === 20 && rated.expectedCents === 200,
        'VariablePrice.rate or estimated_units expected total mismatch',
      );
      const smokeUsageInput: ChargeUsageInput = {quantity: '2.5', unit: 'gpu_minute'};
      const smokeUsage: ChargeUsage = {quantity: smokeUsageInput.quantity, unit: smokeUsageInput.unit};
      const smokeLineTotal: OrderLineTotal = {
        line_item_id: 'gpu',
        gross_cents: 50,
        discount_cents: 0,
        amount_cents: 50,
        charge_count: 1,
        total_units: '2.5',
        unit: 'gpu_minute',
        charge_receipt_ids: ['rcp_1'],
      };
      const smokeReceiptAmount: PaymentReceiptAmount = {value: 50, currency: 'USD'};
      expectThat(
        smokeUsage.unit === 'gpu_minute' && smokeLineTotal.amount_cents === 50 && smokeReceiptAmount.value === 50,
        'variable settlement receipt types mismatch',
      );
      expectThrows(() => new VariablePrice({billing_terms: ' ', open: {max_cents_per_charge: 50}}), RangeError, 'VariablePrice accepted blank billing_terms');
      const sessionAnswers: [Awaited<ReturnType<Quote['add']>>, Awaited<ReturnType<Quote['items']>>] extends [
        QuoteSnapshot,
        QuoteSnapshot,
      ]
        ? true
        : never = true;
      expectThat(sessionAnswers, 'Quote return type mismatch');
      expectThrows(() => new RecurringPrice({amount_cents: 0, frequency: 'MONTHLY'}), RangeError, 'RecurringPrice accepted zero');
      expectThat((await computeProofHash({b: 1, a: 2})) === (await computeProofHash('{"a":2,"b":1}')), 'computeProofHash JSON canonicalization mismatch');
      expectThat((await computeProofHash(new TextEncoder().encode('1Z999'))) === (await computeProofHash('1Z999')), 'computeProofHash bytes/string mismatch');
      const buyerId = await extractBuyerId({
        mandate: {iss: 'https://wallet.example', sub: 'usr_1'},
        merchantOrigin: new URL('https://shop.example'),
      });
      expectThat(typeof buyerId === 'string' && /^sha256:/.test(buyerId), 'extractBuyerId did not return a sha256 pairwise ID');
    }),
  );

  checks.push(
    await runSmokeCheck('smoke.proto_round_trip', () => {
      expectThat(SERVICES.quote.typeName === 'mcp_payments.merchant.v1.QuoteService', 'QuoteService typeName mismatch');
      expectThat(
        SERVICES.processorCheckout.typeName === 'mcp_payments.processor.v1.CheckoutService',
        'processor CheckoutService typeName mismatch',
      );
      expectThat(WALLET_SERVICES.walletCheckout.typeName === 'mcp_payments.wallet.v1.CheckoutService', 'wallet CheckoutService typeName mismatch');
      expectThat(typeof refusalCodeCodec.toProto('quote_frozen') === 'number', 'quote_frozen refusal codec did not return a number');
      expectThat(typeof defineProvider === 'function', 'defineProvider is not a function');
      const roundTripped = roundTripCreateCheckoutRequest('chk_smoke', 'a.b.c');
      expectThat(
        roundTripped.checkoutId === 'chk_smoke' && roundTripped.cartMandateJws === 'a.b.c',
        'CreateCheckoutRequest binary round-trip mismatch',
      );
    }),
  );

  checks.push(
    await runSmokeCheck('smoke.conformance_surface', async () => {
      const conformanceSpecifier = `${PACKAGE_NAME}/providers/conformance`;
      const mod = (await import(conformanceSpecifier)) as {
        CONFORMANCE_DOMAINS?: readonly string[];
        CONFORMANCE_SERVICES?: readonly unknown[];
        CONFORMANCE_FIXTURES?: unknown;
        listConformanceChecks?: (filter?: {services?: readonly string[]; smoke?: boolean}) => readonly {name: string}[];
        listWalletConformanceChecks?: () => readonly {name: string}[];
        conformanceWebhookReceiver?: unknown;
        runConformance?: unknown;
        runServiceConformance?: unknown;
        runWalletConformance?: unknown;
        runSmokeChecks?: unknown;
      };
      expectThat(mod.CONFORMANCE_DOMAINS?.length === 2, 'CONFORMANCE_DOMAINS did not list 2 domains');
      expectThat(mod.CONFORMANCE_SERVICES?.length === 10, 'CONFORMANCE_SERVICES did not list 10 services');
      expectThat(mod.CONFORMANCE_FIXTURES === undefined, 'CONFORMANCE_FIXTURES is still exported');
      expectThat(
        mod.listConformanceChecks?.({services: ['LineItemService']}).map((c) => c.name).join(',') === 'unauthenticated,line_items.round_trip',
        'listConformanceChecks({services: [LineItemService]}) did not list unauthenticated and line_items.round_trip',
      );
      expectThat(
        mod.listConformanceChecks?.({smoke: true}).some((c) => c.name === 'smoke.removed_subpaths') === true,
        'listConformanceChecks({smoke: true}) did not include smoke.removed_subpaths',
      );
      expectThat(mod.listWalletConformanceChecks?.().some((c) => c.name === 'wallet.mandate_verifies') === true, 'listWalletConformanceChecks did not include wallet.mandate_verifies');
      expectThat(typeof mod.runConformance === 'function', 'runConformance is not exported');
      expectThat(typeof mod.runServiceConformance === 'function', 'runServiceConformance is not exported');
      expectThat(typeof mod.runWalletConformance === 'function', 'runWalletConformance is not exported');
      expectThat(typeof mod.conformanceWebhookReceiver === 'function', 'conformanceWebhookReceiver is not exported');
      expectThat(typeof mod.runSmokeChecks === 'function', 'runSmokeChecks is not exported');
    }),
  );

  return summarizeChecks(checks, []);
}
