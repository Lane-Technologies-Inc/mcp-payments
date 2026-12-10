/**
 * @file Protocol-wide conformance checks: RPC outcome liveness across every declared `mcp_payments.processor.v1`
 * service and unauthenticated credential refusal.
 */

import {authSchemeName, refusedAuthFor} from '../transport/auth.js';
import {LaneManagedApiError, channelFor, processorClients} from '../transport/connect.js';
import {PROCESSOR_SERVICES} from '../transport/services.js';
import {CALLER, CALLER_ACTOR, CheckFailed, caseOf, expectThat, runCheck, type ConformanceContext, type Plainly} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck} from './specs.js';

/** Runs universal RPC liveness (`rpcs.<Service>`) and `unauthenticated` checks for all targeted services. */
export async function runUniversalChecks(ctx: ConformanceContext): Promise<ConformanceCheck[]> {
  const results: ConformanceCheck[] = [];

  for (const [key, service] of Object.entries(PROCESSOR_SERVICES)) {
    if (!ctx.shouldInclude([service.typeName])) continue;
    results.push(
      await runCheck(`rpcs.${service.name}`, [service.typeName], ctx.activeDeclared, async () => {
        for (const m of service.methods) {
          const fields = new Set(m.input.fields.map((f) => f.localName));
          const request = {
            ...(fields.has('caller') ? {caller: CALLER} : {}),
            ...(fields.has('actor') ? {actor: CALLER_ACTOR} : {}),
          };
          const res = await ctx.raw[key]![m.localName]!(request).catch((err: unknown) => {
            throw new CheckFailed(`${m.name} answered ${err instanceof LaneManagedApiError ? err.code : String(err)}`);
          });
          expectThat(res.outcome.case !== undefined, `${m.name} answered no outcome`);
        }
      }),
    );
  }

  const [first] = [...Object.values(PROCESSOR_SERVICES)].filter((s) => ctx.activeDeclared.has(s.typeName));
  const refusedAuth = refusedAuthFor(ctx.provider, ctx.options.refusedAuth);
  results.push(
    refusedAuth === null
      ? {
          name: 'unauthenticated',
          status: 'unsupported',
          detail:
            authSchemeName(ctx.provider.authScheme) === 'mtls'
              ? 'the provider authenticates at the TLS layer (mtls)'
              : 'the provider authenticates no call',
        }
      : await runCheck('unauthenticated', first ? [first.typeName] : [SERVICE_IDS.cart], ctx.activeDeclared, async () => {
          const method = first!.methods[0]!;
          const key = Object.entries(PROCESSOR_SERVICES).find(([, s]) => s === first)![0];
          const refused = channelFor(ctx.provider, {...ctx.options, auth: refusedAuth});
          const client = processorClients(refused) as unknown as Record<string, Plainly>;
          const code = await client[key]![method.localName]!({}).then(
            (res) => caseOf(res),
            (err: unknown) => (err instanceof LaneManagedApiError ? err.code : String(err)),
          );
          expectThat(code === 'unauthorized', `${method.name} with a refused credential answered ${code}, not unauthenticated`);
        }),
  );

  return results;
}
