/**
 * @file The `unauthenticated` check: a merchant built with a refused credential is refused. It reads through
 * `lane.lineItems` or `quote(id)` when the processor declares that merchant service, and calls the first RPC of the
 * first declared processor-tier service only for a processor that declares no merchant service.
 */

import {createLanePayments} from '../client/create-lane-payments.js';
import type {RequestHeaders} from '../transport/auth.js';
import {channelFor, processorClients} from '../transport/connect.js';
import {AuthScheme, type Provider} from '../transport/providers.js';
import {SERVICE_DEFINITIONS} from '../transport/services.js';
import {caseOf, codeOf, expectThat, runCheck, type ConformanceContext, type Plainly} from './harness.js';
import {SERVICE_IDS, type ConformanceCheck, type ConformanceOptions} from './specs.js';

/** The credential of a refused merchant: a client id and secret, headers, or both. */
type Refused = {clientId?: string; clientSecret?: string; headers?: RequestHeaders};

function refusedChannelCredentials(provider: Provider, options: ConformanceOptions): Refused | null {
  if (options.refusedClientId !== undefined || options.refusedClientSecret !== undefined || options.refusedHeaders !== undefined) {
    return {
      ...(options.refusedClientId !== undefined ? {clientId: options.refusedClientId} : {}),
      ...(options.refusedClientSecret !== undefined ? {clientSecret: options.refusedClientSecret} : {}),
      ...(options.refusedHeaders !== undefined ? {headers: options.refusedHeaders} : {}),
    };
  }
  switch (provider.authScheme) {
    case AuthScheme.NONE:
    case AuthScheme.MTLS:
      return null;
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

async function refusedCode(ctx: ConformanceContext, creds: Refused): Promise<{what: string; code: string}> {
  const fetchImpl = ctx.options.fetchImpl;
  const failure = (err: unknown) => codeOf(err) ?? String(err);
  if (ctx.activeDeclared.has(SERVICE_IDS.lineItem) || ctx.activeDeclared.has(SERVICE_IDS.quote)) {
    const lane = createLanePayments({provider: ctx.provider, resource: ctx.resource, ...creds, ...(fetchImpl ? {fetchImpl} : {})});
    if (ctx.activeDeclared.has(SERVICE_IDS.lineItem)) return {what: 'lineItems.list', code: await lane.lineItems.list().then(() => 'answered', failure)};
    const quote = lane.as({sub: `conformance-${ctx.run}-refused`}).quote(`conf-refused-${ctx.run}`);
    return {what: 'quote.items', code: await quote.items().then(() => 'answered', failure)};
  }
  const first = SERVICE_DEFINITIONS.find((def) => ctx.activeDeclared.has(def.typeName))!;
  const method = first.service.methods[0]!;
  const {clientId: _id, clientSecret: _secret, headers: _headers, ...rest} = ctx.options;
  const client = processorClients(channelFor(ctx.provider, {...rest, ...creds})) as unknown as Record<string, Plainly>;
  return {what: method.name, code: await client[first.key]![method.localName]!({}).then(caseOf, failure)};
}

/** Runs the `unauthenticated` check. */
export async function runUnauthenticatedCheck(ctx: ConformanceContext): Promise<ConformanceCheck> {
  const creds = refusedChannelCredentials(ctx.provider, ctx.options);
  if (creds === null) {
    return {
      name: 'unauthenticated',
      status: 'unsupported',
      detail: ctx.provider.authScheme === AuthScheme.MTLS ? 'the provider authenticates at the TLS layer (mtls)' : 'the provider authenticates no call',
    };
  }
  const first = SERVICE_DEFINITIONS.find((def) => ctx.activeDeclared.has(def.typeName));
  return runCheck('unauthenticated', [first?.typeName ?? SERVICE_IDS.quote], ctx.activeDeclared, async () => {
    const {what, code} = await refusedCode(ctx, creds);
    expectThat(code === 'unauthorized', `${what} with a refused credential answered ${code}, not unauthenticated`);
  });
}
