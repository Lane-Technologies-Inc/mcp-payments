/**
 * @file Protocol-wide unauthenticated credential refusal check derived from `SERVICE_DEFINITIONS`.
 */

import type {RequestHeaders} from '../transport/auth.js';
import {LaneManagedApiError, channelFor, processorClients} from '../transport/connect.js';
import {AuthScheme, type Provider} from '../transport/providers.js';
import {SERVICE_DEFINITIONS} from '../transport/services.js';
import {caseOf, expectThat, runCheck, type ConformanceContext, type Plainly} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck, type ConformanceOptions} from './specs.js';

function refusedChannelCredentials(
  provider: Provider,
  options: ConformanceOptions,
): {clientId?: string; clientSecret?: string; headers?: RequestHeaders} | null {
  if (
    options.refusedClientId !== undefined ||
    options.refusedClientSecret !== undefined ||
    options.refusedHeaders !== undefined
  ) {
    return {
      ...(options.refusedClientId !== undefined ? {clientId: options.refusedClientId} : {}),
      ...(options.refusedClientSecret !== undefined ? {clientSecret: options.refusedClientSecret} : {}),
      ...(options.refusedHeaders !== undefined ? {headers: options.refusedHeaders} : {}),
    };
  }
  if (provider.authScheme === AuthScheme.NONE || provider.authScheme === AuthScheme.MTLS) return null;
  switch (provider.authScheme) {
    case AuthScheme.API_KEY_HEADER:
      return {headers: {[provider.auth?.headerName ?? 'x-api-key']: 'conformance-refused-key'}};
    case AuthScheme.BASIC:
      return {clientId: 'conformance-refused-client', clientSecret: 'conformance-refused-secret'};
    case AuthScheme.HMAC_SHA256:
      return {
        headers: {
          [provider.auth?.keyIdHeader ?? 'x-key-id']: 'conformance-refused-key-id',
          [provider.auth?.timestampHeader ?? 'x-timestamp']: String(Math.floor(Date.now() / 1000)),
          [provider.auth?.headerName ?? 'x-signature']: `v1=${'0'.repeat(64)}`,
        },
      };
    default:
      return {headers: {authorization: 'Bearer conformance-refused-key'}};
  }
}

/** Runs the `unauthenticated` check against the first declared service in `SERVICE_DEFINITIONS`. */
export async function runUnauthenticatedCheck(ctx: ConformanceContext): Promise<ConformanceCheck> {
  const first = SERVICE_DEFINITIONS.find((def) => ctx.activeDeclared.has(def.typeName));
  const refusedCreds = refusedChannelCredentials(ctx.provider, ctx.options);
  if (refusedCreds === null) {
    return {
      name: 'unauthenticated',
      status: 'unsupported',
      detail:
        ctx.provider.authScheme === AuthScheme.MTLS
          ? 'the provider authenticates at the TLS layer (mtls)'
          : 'the provider authenticates no call',
    };
  }
  return runCheck('unauthenticated', first ? [first.typeName] : [SERVICE_IDS.cart], ctx.activeDeclared, async () => {
    const method = first!.service.methods[0]!;
    const {clientId: _ignoredId, clientSecret: _ignoredSecret, headers: _ignoredHeaders, ...restOptions} = ctx.options;
    const refused = channelFor(ctx.provider, {...restOptions, ...refusedCreds});
    const client = processorClients(refused) as unknown as Record<string, Plainly>;
    const code = await client[first!.key]![method.localName]!({}).then(
      (res) => caseOf(res),
      (err: unknown) => (err instanceof LaneManagedApiError ? err.code : String(err)),
    );
    expectThat(code === 'unauthorized', `${method.name} with a refused credential answered ${code}, not unauthenticated`);
  });
}
