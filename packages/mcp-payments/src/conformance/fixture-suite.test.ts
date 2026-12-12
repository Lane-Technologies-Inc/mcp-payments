import {create} from '@bufbuild/protobuf';
import {EmptySchema} from '@bufbuild/protobuf/wkt';
import {describe, expect, it} from 'vitest';
import {BuyerVaultService, RefusalCode, SavedCardSchema} from '@getonlane/mcp-payments-proto';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';
import {SERVICE_DEFINITIONS} from '../transport/services.js';
import {
  CONFORMANCE_FIXTURES,
  buildServiceRpcFixtures,
  compileConformanceSuite,
  generateConformanceFixtures,
  type ConformanceFixtureSuite,
} from './fixture-suite.js';
import {listConformanceChecks, runServiceConformance} from '../conformance.js';

describe('service-definition-generated conformance suite and JSON fixtures', () => {
  it('generates universal rpcs.<ServiceName> scenarios directly from SERVICE_DEFINITIONS covering every RPC method', () => {
    const rpcFixtures = buildServiceRpcFixtures(SERVICE_DEFINITIONS);
    expect(rpcFixtures).toHaveLength(SERVICE_DEFINITIONS.length);
    for (const [index, def] of SERVICE_DEFINITIONS.entries()) {
      const scenario = rpcFixtures[index]!;
      expect(scenario.name).toBe(`rpcs.${def.name}`);
      expect(scenario.domain).toBe(def.domain);
      expect(scenario.services).toEqual([def.typeName]);
      expect(scenario.generatedFrom).toBe(def.protoFile);
      expect(scenario.steps.map((s) => s.method)).toEqual(def.methods.map((m) => m.name));
      expect(scenario.steps.map((s) => s.path)).toEqual(def.methods.map((m) => m.path));
    }
    const totalGeneratedMethods = rpcFixtures.reduce((sum, s) => sum + s.steps.length, 0);
    const totalDeclaredMethods = SERVICE_DEFINITIONS.reduce((sum, d) => sum + d.methods.length, 0);
    expect(totalGeneratedMethods).toBe(totalDeclaredMethods);
  });

  it('compiles the single fixtures.json file against SERVICE_DEFINITIONS and derives services, domains, and check specs', () => {
    const compiled = compileConformanceSuite(SERVICE_DEFINITIONS, CONFORMANCE_FIXTURES);
    expect(compiled.rpcScenarios).toHaveLength(13);
    expect(compiled.behavioralScenarios).toHaveLength(20);
    expect(listConformanceChecks()).toHaveLength(34);

    const generatedAll = generateConformanceFixtures();
    expect(generatedAll.schemaVersion).toBe(CONFORMANCE_FIXTURES.schemaVersion);
    expect(generatedAll.scenarios).toHaveLength(33);
    expect(generatedAll.scenarios.every((s) => Array.isArray(s.services) && s.services.length > 0)).toBe(true);
    expect(generatedAll.scenarios.every((s) => s.steps.every((st) => typeof st.path === 'string' && st.path.startsWith('/')))).toBe(true);

    const filteredVault = generateConformanceFixtures({services: ['BuyerVaultService']});
    expect(filteredVault.scenarios.map((s) => s.name)).toEqual(['rpcs.BuyerVaultService', 'buyer_vault.round_trip']);

    const filteredWallet = generateConformanceFixtures({domain: 'wallet'});
    expect(filteredWallet.scenarios.map((s) => s.name)).toEqual(['rpcs.WalletService']);
  });

  it('rejects fixtures naming an unknown service, unknown method, invalid proto request field, invalid outcome, or duplicate scenario', () => {
    const base = (scenarios: ConformanceFixtureSuite['scenarios']): ConformanceFixtureSuite => ({
      schemaVersion: '2026-12-08',
      defaults: CONFORMANCE_FIXTURES.defaults,
      scenarios,
    });

    expect(() =>
      compileConformanceSuite(
        SERVICE_DEFINITIONS,
        base([
          {
            name: 'bad.service',
            description: 'unknown service',
            steps: [{service: 'MissingService', method: 'Foo', request: {}, expect: {anyOutcome: true}}],
          },
        ]),
      ),
    ).toThrow(/unknown service "MissingService"/);

    expect(() =>
      compileConformanceSuite(
        SERVICE_DEFINITIONS,
        base([
          {
            name: 'bad.method',
            description: 'unknown method',
            steps: [{service: 'BuyerVaultService', method: 'DoesNotExist', request: {}, expect: {anyOutcome: true}}],
          },
        ]),
      ),
    ).toThrow(/unknown method "DoesNotExist" on BuyerVaultService/);

    expect(() =>
      compileConformanceSuite(
        SERVICE_DEFINITIONS,
        base([
          {
            name: 'bad.request',
            description: 'unknown proto request field',
            steps: [
              {
                service: 'BuyerVaultService',
                method: 'ListBuyerPaymentMethods',
                request: {notAProtoField: 'x'},
                expect: {outcome: 'list'},
              },
            ],
          },
        ]),
      ),
    ).toThrow(/does not match mcp_payments\.processor\.v1\.ListBuyerPaymentMethodsRequest/);

    expect(() =>
      compileConformanceSuite(
        SERVICE_DEFINITIONS,
        base([
          {
            name: 'bad.outcome',
            description: 'unknown outcome member',
            steps: [
              {
                service: 'BuyerVaultService',
                method: 'ListBuyerPaymentMethods',
                request: {buyerId: 'sha256:0'},
                expect: {outcome: 'notAnOutcome'},
              },
            ],
          },
        ]),
      ),
    ).toThrow(/unknown outcome "notAnOutcome"/);

    expect(() =>
      compileConformanceSuite(
        SERVICE_DEFINITIONS,
        base([
          {
            name: 'bad.refusal',
            description: 'unknown refusal code',
            steps: [
              {
                service: 'BuyerVaultService',
                method: 'ListBuyerPaymentMethods',
                request: {buyerId: 'sha256:0'},
                expect: {outcome: 'refusal:not_a_real_refusal'},
              },
            ],
          },
        ]),
      ),
    ).toThrow(/unknown refusal code "not_a_real_refusal"/);

    expect(() =>
      compileConformanceSuite(
        SERVICE_DEFINITIONS,
        base([
          {
            name: 'dup.one',
            description: 'first',
            steps: [{service: 'BuyerVaultService', method: 'ListBuyerPaymentMethods', request: {buyerId: 'b'}, expect: {outcome: 'list'}}],
          },
          {
            name: 'dup.one',
            description: 'second',
            steps: [{service: 'BuyerVaultService', method: 'ListBuyerPaymentMethods', request: {buyerId: 'b'}, expect: {outcome: 'list'}}],
          },
        ]),
      ),
    ).toThrow(/duplicate conformance scenario name "dup.one"/);
  });

  it('executes a custom chained JSON fixture suite and reports expected-output mismatches', async () => {
    const cards = new Map<string, string>();
    let seq = 0;
    const mock = laneMock((router) => {
      router.service(BuyerVaultService, {
        listBuyerPaymentMethods: async (req) => ({
          outcome: {
            case: 'list' as const,
            value: {
              paymentMethods: [...cards.entries()]
                .filter(([, b]) => b === req.buyerId)
                .map(([cardId]) => create(SavedCardSchema, {cardId, brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030})),
            },
          },
        }),
        vaultBuyerPaymentMethod: async (req) => {
          const cardId = `card_custom_${++seq}`;
          cards.set(cardId, req.buyerId);
          return {
            outcome: {
              case: 'vaulted' as const,
              value: {paymentMethod: create(SavedCardSchema, {cardId, brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030})},
            },
          };
        },
        detachBuyerPaymentMethod: async (req) => {
          if (!cards.delete(req.cardId)) {
            return {outcome: {case: 'refusal' as const, value: {code: RefusalCode.NOT_FOUND, message: 'missing'}}};
          }
          return {outcome: {case: 'detached' as const, value: create(EmptySchema)}};
        },
      });
    }, 'http://127.0.0.1:3019');

    const customSuite: ConformanceFixtureSuite = {
      schemaVersion: '2026-12-08',
      defaults: CONFORMANCE_FIXTURES.defaults,
      scenarios: [
        {
          name: 'custom.vault_chain',
          description: 'Custom chained vault and detach fixture.',
          vars: {buyerId: 'sha256:{{runPadB}}'},
          steps: [
            {
              id: 'vaulted',
              service: 'BuyerVaultService',
              method: 'VaultBuyerPaymentMethod',
              request: {
                buyerId: '{{vars.buyerId}}',
                fromToken: {
                  paymentMethodToken: 'tok_custom',
                  cardFingerprint: 'fp_custom',
                  brand: 'visa',
                  last4: '4242',
                  expMonth: 12,
                  expYear: 2030,
                },
              },
              expect: {outcome: 'vaulted', equals: {'vaulted.paymentMethod.last4': '4242'}},
            },
            {
              service: 'BuyerVaultService',
              method: 'DetachBuyerPaymentMethod',
              request: {cardId: '{{steps.vaulted.vaulted.paymentMethod.cardId}}'},
              expect: {outcome: 'detached'},
            },
          ],
        },
        {
          name: 'custom.expected_mismatch',
          description: 'Fails cleanly when an expected output value does not match.',
          steps: [
            {
              service: 'BuyerVaultService',
              method: 'VaultBuyerPaymentMethod',
              request: {
                buyerId: 'sha256:{{runPadA}}',
                fromToken: {
                  paymentMethodToken: 'tok_mismatch',
                  cardFingerprint: 'fp_mismatch',
                  brand: 'visa',
                  last4: '4242',
                  expMonth: 12,
                  expYear: 2030,
                },
              },
              expect: {outcome: 'vaulted', equals: {'vaulted.paymentMethod.last4': '9999'}},
            },
          ],
        },
      ],
    };

    const report = await runServiceConformance({
      baseUrl: 'http://127.0.0.1:3019',
      services: ['BuyerVaultService'],
      fixtures: customSuite,
      fetchImpl: mock.fetch,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'custom.vault_chain')).toEqual({name: 'custom.vault_chain', status: 'passed'});
    expect(report.checks.find((c) => c.name === 'custom.expected_mismatch')).toMatchObject({
      name: 'custom.expected_mismatch',
      status: 'failed',
      detail: expect.stringContaining('vaulted.paymentMethod.last4 was "4242", expected "9999"'),
    });
  });
});
