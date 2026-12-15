/**
 * @file The Connect transport, typed protobuf RPC service clients, and error mapping of the SDK to one processor of
 * the provider registry: `channelFor`, `processorClients`, `LaneManagedApiError`, `answerOf`, `refusedError`, and
 * `httpApiError`.
 */

import type {DescMethod, DescMethodUnary, DescService, MessageInitShape, MessageShape} from '@bufbuild/protobuf';
import {MethodOptions_IdempotencyLevel as Level} from '@bufbuild/protobuf/wkt';
import {Code, ConnectError, createClient, type Interceptor, type Transport} from '@connectrpc/connect';
import {createConnectTransport} from '@connectrpc/connect-web';
import type {Refusal as ProtoRefusal} from '@getonlane/mcp-payments-proto/common/v1';
import {Role} from '@getonlane/mcp-payments-proto/registry/v1';
import {LANE_USER_AGENT, REQUEST_ERROR_CODES, type RequestErrorCode} from '../definitions.js';
import {BACKOFF, RPC_ATTEMPT_TIMEOUT_MS, backoffDelayMs, sleep, type Backoff} from '../lib/common.js';
import {AP2_ERROR_CODES, refusalCodeCodec, type Ap2ErrorCode} from '../lib/proto.js';
import {buildHeadersInterceptor, type RequestHeaders} from './auth.js';
import {checkProvider, type Provider} from './providers.js';
import {PROCESSOR_SERVICES} from './services.js';

/**
 * A Lane request that failed without a Lane answer. `code` is stable: for a call of a Lane service it is the RPC
 * status in snake case (`unavailable`, `deadline_exceeded`, `internal`, …), and `unauthorized` for a missing or
 * unknown API key; for a refusal it is the refusal code; for any other Lane HTTP call it is the refusal code of a
 * `{code, message}` body that the SDK knows on a 4xx answer, else `http_<status>`. `status` is the HTTP status, or
 * for a Lane service call the HTTP status of its RPC status. `body` holds the parsed JSON of an HTTP answer, or its text.
 * `cause` holds the network error when no answer arrived.
 */
export class LaneManagedApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown, options?: {cause?: unknown; code?: string}) {
    super(message, options?.cause === undefined ? undefined : {cause: options.cause});
    this.name = 'LaneManagedApiError';
    this.status = status;
    this.code = options?.code ?? `http_${status}`;
    this.body = body;
  }
}

const HTTP_STATUS: Record<Code, number> = {
  [Code.Canceled]: 499,
  [Code.Unknown]: 500,
  [Code.InvalidArgument]: 400,
  [Code.DeadlineExceeded]: 504,
  [Code.NotFound]: 404,
  [Code.AlreadyExists]: 409,
  [Code.PermissionDenied]: 403,
  [Code.ResourceExhausted]: 429,
  [Code.FailedPrecondition]: 400,
  [Code.Aborted]: 409,
  [Code.OutOfRange]: 400,
  [Code.Unimplemented]: 501,
  [Code.Internal]: 500,
  [Code.Unavailable]: 503,
  [Code.DataLoss]: 500,
  [Code.Unauthenticated]: 401,
};

const snake = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

/**
 * Answers the `LaneManagedApiError` of a failed service call. `Unauthenticated` becomes `unauthorized` with status
 * 401, which a missing or unknown API key answered before; any other RPC status keeps its name. The message is
 * `<code>: <message of the server>`, and the cause is the cause of the RPC error, never the RPC error itself.
 */
export function laneApiErrorOf(err: unknown): LaneManagedApiError {
  const e = ConnectError.from(err);
  const code = e.code === Code.Unauthenticated ? 'unauthorized' : snake(Code[e.code]);
  return new LaneManagedApiError(HTTP_STATUS[e.code], `${code}: ${e.rawMessage}`, undefined, {code, cause: e.cause});
}

const REFUSAL_STATUS: Record<Exclude<Ap2ErrorCode | RequestErrorCode, 'unauthorized'>, number> = {
  invalid_request: 400,
  not_found: 404,
  ap2_caller_unauthenticated: 401,
  ap2_owner_mismatch: 403,
  ap2_mandate_missing: 409,
  ap2_cart_empty: 409,
  ap2_cart_frozen: 409,
  ap2_cart_lines_conflict: 409,
  ap2_checkout_closed: 409,
  ap2_tool_revision_changed: 409,
  ap2_args_hash_mismatch: 409,
  ap2_mandate_replayed: 409,
  store_conflict: 409,
  ap2_payment_receipt_missing: 422,
  ap2_payment_receipt_invalid: 422,
  ap2_processor_not_accepted: 422,
  ap2_line_item_unavailable: 422,
  ap2_cart_hash_mismatch: 422,
  ap2_mandate_expired: 422,
  ap2_environment_mismatch: 422,
  ap2_buyer_fields_missing: 422,
  ap2_buyer_identity_mismatch: 422,
  ap2_charge_invalid: 422,
  ap2_event_admission_failed: 503,
};

/**
 * Answers the `LaneManagedApiError` of a refusal that a catalog, identity or processor call throws: `code` is the
 * refusal code string, `body` is `{code, message}`, the message is `<code>: <message>`, and `status` is the HTTP
 * status that the refusal code maps to, such as 404 for `not_found` and 409 for `ap2_checkout_closed`.
 */
export const refusedError = (r: ProtoRefusal | {code: keyof typeof REFUSAL_STATUS; message: string}): LaneManagedApiError => {
  const code = typeof r.code === 'number' ? refusalCodeCodec.fromProto(r.code, 'refusal.code') : r.code;
  return new LaneManagedApiError(REFUSAL_STATUS[code], `${code}: ${r.message}`, {code, message: r.message}, {code});
};

const KNOWN_CODES: ReadonlySet<string> = new Set([...AP2_ERROR_CODES, ...REQUEST_ERROR_CODES]);

/**
 * Answers the `LaneManagedApiError` of a Lane HTTP call that failed with `status`. For a 4xx status, `code` is the
 * `code` of a `{code, message}` body when it is a refusal or request code that the SDK knows, so the engine answers it
 * as that refusal; else, and for every other status, it is `http_<status>`, so a 5xx stays a thrown error that a caller
 * can retry. `body` keeps the answer. The message is the `message` of the body, else `fallback`.
 */
export function httpApiError(status: number, body: unknown, fallback: string): LaneManagedApiError {
  const b = body !== null && typeof body === 'object' ? (body as {code?: unknown; message?: unknown}) : {};
  const refusal = status >= 400 && status < 500 && typeof b.code === 'string' && KNOWN_CODES.has(b.code);
  const code = refusal ? (b.code as string) : `http_${status}`;
  return new LaneManagedApiError(status, typeof b.message === 'string' ? b.message : fallback, body, {code});
}

/**
 * The options of `channelFor`: optional server `clientId` and `clientSecret` sent as HTTP Basic auth, optional custom
 * `headers` (static map or per-request callback), a `fetch` to use in place of the global one, the timeout of one
 * attempt, and the retry rule.
 */
export type ChannelOptions = {
  clientId?: string;
  clientSecret?: string;
  resource?: URL;
  headers?: RequestHeaders;
  fetchImpl?: typeof fetch;
  attemptTimeoutMs?: number;
  backoff?: Backoff;
};

const RETRYABLE: ReadonlySet<Code> = new Set([Code.Unknown, Code.Unavailable, Code.DeadlineExceeded, Code.ResourceExhausted]);

/**
 * True when a repeat of the call cannot do harm: the rpc is `NO_SIDE_EFFECTS` or `IDEMPOTENT` in the proto, or the
 * request carries a non-blank `idempotency_key`.
 */
export function retrySafe(method: DescMethod, message: unknown): boolean {
  if (method.idempotency === Level.NO_SIDE_EFFECTS || method.idempotency === Level.IDEMPOTENT) return true;
  const key = (message as {idempotencyKey?: unknown}).idempotencyKey;
  return typeof key === 'string' && key.trim() !== '';
}

const providerHeaders =
  (provider: Provider): Interceptor =>
  (next) =>
  (req) => {
    req.header.set('user-agent', LANE_USER_AGENT);
    req.header.set(provider.apiVersionHeader, provider.apiVersion);
    return next(req);
  };

const retrying =
  (attemptTimeoutMs: number, backoff: Backoff): Interceptor =>
  (next) =>
  async (req) => {
    const safe = retrySafe(req.method, req.message);
    for (let attempt = 1; ; attempt++) {
      const attemptSignal = new AbortController();
      const cancel = () => attemptSignal.abort(req.signal.reason);
      req.signal.addEventListener('abort', cancel);
      const timer = setTimeout(
        () => attemptSignal.abort(new ConnectError(`the processor did not answer within ${attemptTimeoutMs} ms`, Code.DeadlineExceeded)),
        attemptTimeoutMs,
      );
      try {
        return await next({...req, signal: attemptSignal.signal});
      } catch (err) {
        const reason: unknown = attemptSignal.signal.aborted && !req.signal.aborted ? attemptSignal.signal.reason : err;
        if (!(reason instanceof ConnectError) && !(reason instanceof TypeError)) throw ConnectError.from(reason, Code.Internal);
        const failure =
          reason instanceof ConnectError ? reason : new ConnectError(`the processor did not answer: ${reason.message}`, Code.Unavailable, undefined, undefined, reason);
        if (!safe || req.signal.aborted || attempt > backoff.maxRetries || !RETRYABLE.has(failure.code)) throw failure;
      } finally {
        clearTimeout(timer);
        req.signal.removeEventListener('abort', cancel);
      }
      await sleep(backoffDelayMs(attempt, backoff));
    }
  };

/**
 * The Connect transport to the processor `provider`, in the binary protobuf format over `fetch`, so it runs where
 * only `fetch` exists. Every call attaches the SDK user agent, the API version of the provider in its version header,
 * optional HTTP Basic `clientId` and `clientSecret` credentials, and any custom `headers`. Each attempt waits at most
 * `attemptTimeoutMs` (`RPC_ATTEMPT_TIMEOUT_MS`). A call that `retrySafe` allows is retried after a network failure (a
 * `TypeError` of `fetch`), a timeout, `unavailable`, `resource_exhausted` or `unknown`, at most `backoff.maxRetries`
 * times with the delays of `BACKOFF`. `internal`, which also stands for an answer that is not the Connect protocol, is
 * never retried.
 *
 * Throws a `TypeError` that names the field of the provider when `checkProvider` refuses it as a processor (its
 * `role`, `protocol`, `auth_scheme`, `api_version`, `api_version_header`, `base_url` or `keys`), or when
 * `options.clientId`, `options.clientSecret`, or `options.headers` is malformed.
 */
export function channelFor(provider: Provider, options: ChannelOptions = {}): Transport {
  checkProvider(provider, 'provider', Role.PROCESSOR);
  const attachHeaders = buildHeadersInterceptor({
    ...(options.clientId !== undefined ? {clientId: options.clientId} : {}),
    ...(options.clientSecret !== undefined ? {clientSecret: options.clientSecret} : {}),
    ...(options.resource !== undefined ? {resource: options.resource} : {}),
    ...(options.headers !== undefined ? {headers: options.headers} : {}),
  });
  return createConnectTransport({
    baseUrl: new URL(provider.baseUrl).href,
    useBinaryFormat: true,
    ...(options.fetchImpl ? {fetch: options.fetchImpl} : {}),
    interceptors: [
      providerHeaders(provider),
      attachHeaders,
      retrying(options.attemptTimeoutMs ?? RPC_ATTEMPT_TIMEOUT_MS, options.backoff ?? BACKOFF),
    ],
  });
}

/** One service client speaking native `@getonlane/mcp-payments-proto` messages directly. */
export type RpcClient<S extends DescService> = {
  readonly [M in keyof S['method']]: S['method'][M] extends DescMethodUnary<infer I, infer O>
    ? (request: MessageInitShape<I>) => Promise<MessageShape<O>>
    : never;
};

/** One client of each `mcp_payments.processor.v1` service. Each method throws `LaneManagedApiError`, never a `ConnectError`. */
export type ProcessorClients = {
  readonly [K in keyof typeof PROCESSOR_SERVICES]: RpcClient<(typeof PROCESSOR_SERVICES)[K]>;
};

function rpcClient<S extends DescService>(service: S, transport: Transport): RpcClient<S> {
  const client = createClient(service, transport) as unknown as Record<string, (request: unknown) => Promise<never>>;
  const call = (m: DescMethod) => async (request: unknown) =>
    client[m.localName]!(request).catch((err: unknown) => {
      throw laneApiErrorOf(err);
    });
  return Object.fromEntries(service.methods.map((m) => [m.localName, call(m)])) as unknown as RpcClient<S>;
}

/**
 * Answers one client of each `mcp_payments.processor.v1` service over `transport`, speaking generated protobuf messages
 * directly. Each method throws `LaneManagedApiError` for an RPC error.
 */
export function processorClients(transport: Transport): ProcessorClients {
  return Object.fromEntries(Object.entries(PROCESSOR_SERVICES).map(([key, service]) => [key, rpcClient(service, transport)])) as ProcessorClients;
}

/** The `outcome` of a response: one member of a oneof, or none. */
type Outcome = {case: string | undefined; value?: unknown};

/** The members of `outcome` that are an answer: every member but `refusal`. */
export type Answer<O extends Outcome> = Exclude<O, {case: 'refusal' | undefined}>;

/** Throws the `LaneManagedApiError` of a response with no `outcome` member, which no Lane service answers. */
export const noOutcome = (): LaneManagedApiError => new LaneManagedApiError(500, 'internal: Lane answered with no outcome', undefined, {code: 'internal'});

/**
 * Answers the answer member of `outcome`. Throws `refusedError` for a refusal, and `LaneManagedApiError` with code
 * `internal` when the response has no member.
 */
export function answerOf<O extends Outcome>(outcome: O): Answer<O> {
  if (outcome.case === undefined) throw noOutcome();
  if (outcome.case === 'refusal') throw refusedError(outcome.value as ProtoRefusal);
  return outcome as Answer<O>;
}
