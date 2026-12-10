import {describe, expect, it} from 'vitest';
import {listConformanceChecks, runSmokeChecks} from '../conformance.js';
import {SMOKE_CHECK_SPECS} from './specs.js';

describe('runSmokeChecks', () => {
  it('lists smoke checks on demand and combines them with protocol checks when filtered', () => {
    const smokeOnly = listConformanceChecks({smoke: true});
    expect(smokeOnly.map((c) => c.name)).toEqual(SMOKE_CHECK_SPECS.map((c) => c.name));
    expect(smokeOnly.every((c) => c.domain === 'smoke')).toBe(true);

    const combined = listConformanceChecks({services: ['BuyerVaultService'], smoke: true});
    expect(combined.map((c) => c.name)).toEqual([
      ...SMOKE_CHECK_SPECS.map((c) => c.name),
      'rpcs.BuyerVaultService',
      'unauthenticated',
      'buyer_vault.round_trip',
    ]);
  });

  it('passes every packaged SDK and consumer smoke check with zero network calls', async () => {
    const report = await runSmokeChecks();
    expect(report.ok).toBe(true);
    expect(report.failed).toBe(0);
    expect(report.unsupported).toBe(0);
    expect(report.passed).toBe(SMOKE_CHECK_SPECS.length);
    expect(report.checks.map((c) => c.name)).toEqual(SMOKE_CHECK_SPECS.map((c) => c.name));
  });
});
