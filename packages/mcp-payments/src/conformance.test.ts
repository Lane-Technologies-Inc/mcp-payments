import {create} from '@bufbuild/protobuf';
import {EmptySchema} from '@bufbuild/protobuf/wkt';
import {describe, expect, it} from 'vitest';
import {
  AuthScheme,
  BuyerVaultService,
  CartService,
  CheckoutService,
  MandateKind,
  PaymentRequiredSchema,
  ProcessorDetailsSchema,
  RefusalCode,
  SavedCardSchema,
  SigningRequiredSchema,
} from '@getonlane/mcp-payments-proto';
import {
  CONFORMANCE_DOMAINS,
  CONFORMANCE_SERVICES,
  listConformanceChecks,
  runConformance,
  runServiceConformance,
} from './conformance.js';
import {LANE_PROCESSOR, generateLaneKeyPair, type Provider} from './index.js';
import {laneMock} from '../fixtures/lane-mock.fixture.js';

const CLIENT_ID = 'mcpc_conformance';
const CLIENT_SECRET = 'mcps_test_conformance';
const CREDS = {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET};
const declaring = (services: readonly string[]): Provider => ({
  ...LANE_PROCESSOR,
  processor: create(ProcessorDetailsSchema, {...LANE_PROCESSOR.processor, services: [...services]}),
});

describe('runConformance and runServiceConformance', () => {
  it('lists checks for all 13 services across the 3 domains and filters by service or domain', () => {
    expect(CONFORMANCE_DOMAINS).toEqual(['merchant', 'payment_processor', 'wallet']);
    expect(CONFORMANCE_SERVICES).toHaveLength(13);

    const all = listConformanceChecks();
    expect(all).toHaveLength(34);
    expect(listConformanceChecks({services: ['BuyerVaultService']}).map((c) => c.name)).toEqual([
      'rpcs.BuyerVaultService',
      'unauthenticated',
      'buyer_vault.round_trip',
    ]);
    expect(listConformanceChecks({domain: 'wallet'}).map((c) => c.name)).toEqual([
      'rpcs.WalletService',
      'unauthenticated',
    ]);
    expect(listConformanceChecks({services: ['ProcessorSessionService', 'WalletService']}).map((c) => c.name)).toEqual([
      'rpcs.ProcessorSessionService',
      'rpcs.WalletService',
      'unauthenticated',
      'processor.session_round_trip',
      'processor.cart_immutability',
      'wallet.decline_and_tamper',
    ]);
    expect(() => listConformanceChecks({services: ['NotARealService']})).toThrow(RangeError);
    expect(() => listConformanceChecks({domain: 'bogus' as never})).toThrow(RangeError);
  });

  it('reports every check of a service that the provider does not declare as unsupported, and calls nothing', async () => {
    const mock = laneMock();
    const report = await runConformance(declaring([]), {...CREDS, fetchImpl: mock.fetch});
    expect(report.map((c) => c.status)).toEqual(Array(report.length).fill('unsupported'));
    expect(report.map((c) => c.name)).toEqual(listConformanceChecks().map((c) => c.name));
    expect(mock.calls).toEqual([]);
  });

  it('fails a declared service whose rpcs answer no outcome, and a processor that serves a refused key', async () => {
    const mock = laneMock();
    const report = await runConformance(declaring([CartService.typeName]), {...CREDS, fetchImpl: mock.fetch});
    const byName = Object.fromEntries(report.map((c) => [c.name, c]));
    expect(byName['rpcs.CartService']).toEqual({name: 'rpcs.CartService', status: 'failed', detail: 'AddCartLine answered no outcome'});
    expect(byName['unauthenticated']).toMatchObject({status: 'failed', detail: 'AddCartLine with a refused credential answered undefined, not unauthenticated'});
    expect(byName['cart.round_trip']).toMatchObject({status: 'failed', detail: 'the cart rpc answered undefined'});
    expect(byName['line_items.round_trip']?.status).toBe('unsupported');
    expect(byName['processor.session_round_trip']?.status).toBe('unsupported');
  });

  it('reports the credential check as unsupported for a provider that authenticates no call', async () => {
    const report = await runConformance({...declaring([]), authScheme: AuthScheme.NONE}, {fetchImpl: laneMock().fetch});
    expect(report.find((c) => c.name === 'unauthenticated')).toEqual({name: 'unauthenticated', status: 'unsupported', detail: 'the provider authenticates no call'});
  });

  it('verifies a standalone BuyerVaultService implementation using runServiceConformance without a provider.json', async () => {
    const cards = new Map<string, Array<{cardId: string; brand: string; last4: string; expMonth: number; expYear: number; label?: string}>>();
    let seq = 0;
    const mock = laneMock((router) => {
      router.service(BuyerVaultService, {
        listBuyerPaymentMethods: async (req) => {
          if (!req.buyerId) return {outcome: {case: 'refusal' as const, value: {code: RefusalCode.INVALID_REQUEST, message: 'buyer_id required'}}};
          return {outcome: {case: 'list' as const, value: {paymentMethods: (cards.get(req.buyerId) ?? []).map((c) => create(SavedCardSchema, c))}}};
        },
        vaultBuyerPaymentMethod: async (req) => {
          if (!req.buyerId || req.source.case !== 'fromToken') {
            return {outcome: {case: 'refusal' as const, value: {code: RefusalCode.INVALID_REQUEST, message: 'from_token required'}}};
          }
          const card = {
            cardId: `card_${++seq}`,
            brand: req.source.value.brand,
            last4: req.source.value.last4,
            expMonth: req.source.value.expMonth,
            expYear: req.source.value.expYear,
            ...(req.source.value.label ? {label: req.source.value.label} : {}),
          };
          cards.set(req.buyerId, [...(cards.get(req.buyerId) ?? []), card]);
          return {outcome: {case: 'vaulted' as const, value: {paymentMethod: create(SavedCardSchema, card)}}};
        },
        detachBuyerPaymentMethod: async (req) => {
          if (!req.cardId) return {outcome: {case: 'refusal' as const, value: {code: RefusalCode.INVALID_REQUEST, message: 'card_id required'}}};
          for (const [buyerId, list] of cards.entries()) {
            if (list.some((c) => c.cardId === req.cardId)) {
              cards.set(buyerId, list.filter((c) => c.cardId !== req.cardId));
              return {outcome: {case: 'detached' as const, value: create(EmptySchema)}};
            }
          }
          return {outcome: {case: 'refusal' as const, value: {code: RefusalCode.NOT_FOUND, message: 'unknown card'}}};
        },
      });
    }, 'http://127.0.0.1:3010');

    const report = await runServiceConformance({
      baseUrl: 'http://127.0.0.1:3010',
      services: ['BuyerVaultService'],
      fetchImpl: mock.fetch,
    });
    expect(report.ok).toBe(true);
    expect(report.services).toEqual([BuyerVaultService.typeName]);
    expect(report.checks).toEqual([
      {name: 'rpcs.BuyerVaultService', status: 'passed'},
      {name: 'unauthenticated', status: 'unsupported', detail: 'the provider authenticates no call'},
      {name: 'buyer_vault.round_trip', status: 'passed'},
    ]);
    await expect(runServiceConformance({services: ['BuyerVaultService']})).rejects.toThrow(TypeError);
  });

  it('forwards options.resource to RequirePayment during cart.frozen and rejects non-URL resource', async () => {
    const resource = new URL('https://multi-resource.example/mcp');
    const seenResources: (string | undefined)[] = [];
    const mock = laneMock((router) => {
      router
        .service(CartService, {
          addCartLine: async (req) => ({outcome: {case: 'cart', value: {cartId: req.cartId, currency: 'USD', lines: []}}}),
        })
        .service(CheckoutService, {
          requirePayment: async (req) => {
            seenResources.push(req.resource);
            return {outcome: {case: 'refusal', value: {code: RefusalCode.AP2_CALLER_UNAUTHENTICATED, message: 'stop'}}};
          },
        });
    });
    await runConformance(declaring([CartService.typeName, CheckoutService.typeName]), {
      ...CREDS,
      resource,
      fetchImpl: mock.fetch,
    });
    expect(seenResources).toContain(resource.href);
    await expect(
      runConformance(declaring([]), {...CREDS, resource: 'https://not-a-url.example/mcp' as unknown as URL}),
    ).rejects.toThrow(TypeError);
  });

  it('completes cart.frozen via SigningRequired when signingKeys is provided', async () => {
    const signingKeys = await generateLaneKeyPair({kid: 'k_conf'});
    const resource = new URL('https://self-managed.example/mcp');
    let frozen = false;
    const mock = laneMock((router) => {
      router
        .service(CartService, {
          addCartLine: async (req) =>
            frozen
              ? {outcome: {case: 'refusal' as const, value: {code: RefusalCode.AP2_CART_FROZEN, message: 'frozen'}}}
              : {outcome: {case: 'cart' as const, value: {cartId: req.cartId, currency: 'USD', lines: []}}},
        })
        .service(CheckoutService, {
          requirePayment: async (req) => {
            if (req.clientSigning && req.signedMandates.length === 0) {
              return {
                outcome: {
                  case: 'signingRequired' as const,
                  value: create(SigningRequiredSchema, {
                    checkoutId: 'chk_conf_1',
                    mandates: [
                      {
                        kind: MandateKind.CART,
                        jwtType: 'ap2+cart+jwt',
                        canonicalClaimsJson: new TextEncoder().encode(JSON.stringify({iss: resource.href, checkout_id: 'chk_conf_1'})),
                      },
                    ],
                  }),
                },
              };
            }
            frozen = req.signedMandates.length === 1;
            return {
              outcome: {
                case: 'paymentRequired' as const,
                value: create(PaymentRequiredSchema, {
                  merchantMcpUrl: resource.href,
                  tool: req.tool,
                  checkoutId: 'chk_conf_1',
                  maximumTotalCents: 100n,
                  currency: 'USD',
                  nextStep: 'Approve.',
                }),
              },
            };
          },
        });
    });
    const report = await runConformance(declaring([CartService.typeName, CheckoutService.typeName]), {
      ...CREDS,
      resource,
      signingKeys,
      fetchImpl: mock.fetch,
    });
    expect(report.find((c) => c.name === 'cart.frozen')).toEqual({name: 'cart.frozen', status: 'passed'});
  });
});
