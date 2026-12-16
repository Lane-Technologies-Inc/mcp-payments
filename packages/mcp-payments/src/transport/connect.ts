/**
 * @file The Connect transport, typed protobuf RPC service clients, and error mapping of the SDK to one processor of
 * the provider registry: `channelFor`, `processorClients`, `LanePaymentsError`, `answerOf` and `refusedError`.
 */

import type {DescMethod, DescMethodUnary, DescService, MessageInitShape, MessageShape} from '@bufbuild/protobuf';
import {MethodOptions_IdempotencyLevel as Level} from '@bufbuild/protobuf/wkt';
import {Code, ConnectError, createClient, type Interceptor, type Transport} from '@connectrpc/connect';
import {createConnectTransport} from '@connectrpc/connect-web';
import type {Refusal as ProtoRefusal} from '@getonlane/mcp-payments-proto/common/v1';
import {Role} from '@getonlane/mcp-payments-proto/registry/v1';
import {LANE_USER_AGENT, type RequestErrorCode} from '../definitions.js';
import {BACKOFF, RPC_ATTEMPT_TIMEOUT_MS, backoffDelayMs, sleep, type Backoff} from '../lib/common.js';
import {refusalCodeCodec, type RefusalCode} from '../lib/proto.js';
import {buildHeadersInterceptor, type RequestHeaders} from './auth.js';
import {checkProvider, type Provider} from './providers.js';
import {SERVICES} from './services.js';

/** The code of an RPC status that a processor answered, in snake case; `unauthorized` stands for `unauthenticated`. */
export type RpcErrorCode =
  | 'canceled'
  | 'unknown'
  | 'invalid_argument'
  | 'deadline_exceeded'
  | 'not_found'
  | 'already_exists'
  | 'permission_denied'
  | 'resource_exhausted'
  | 'failed_precondition'
  | 'aborted'
  | 'out_of_range'
  | 'unimplemented'
  | 'internal'
  | 'unavailable'
  | 'data_loss'
  | 'unauthorized';

/** Every `code` of a `LanePaymentsError`: a refusal code, a request error code, or an RPC status code. */
export type LanePaymentsErrorCode = RefusalCode | RequestErrorCode | RpcErrorCode;

/**
 * A Lane request that failed without a Lane answer. `code` is stable: for a refusal it is the refusal code, for a
 * failed call of a Lane service it is the RPC status in snake case (`unavailable`, `deadline_exceeded`, `internal`,
 * …), and `unauthorized` for missing or unknown credentials. `status` is the HTTP status of the refusal code or of the
 * RPC status. `body` holds `{code, message}` for a refusal. `cause` holds the network error when no answer arrived.
 */
export class LanePaymentsError extends Error {
  readonly status: number;
  readonly code: LanePaymentsErrorCode;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown, options: {code: LanePaymentsErrorCode; cause?: unknown}) {
    super(message, options.cause === undefined ? undefined : {cause: options.cause});
    this.name = 'LanePaymentsError';
    this.status = status;
    this.code = options.code;
    this.body = body;
  }
}

const RPC_ERROR: Record<Code, [RpcErrorCode, number]> = {
  [Code.Canceled]: ['canceled', 499],
  [Code.Unknown]: ['unknown', 500],
  [Code.InvalidArgument]: ['invalid_argument', 400],
  [Code.DeadlineExceeded]: ['deadline_exceeded', 504],
  [Code.NotFound]: ['not_found', 404],
  [Code.AlreadyExists]: ['already_exists', 409],
  [Code.PermissionDenied]: ['permission_denied', 403],
  [Code.ResourceExhausted]: ['resource_exhausted', 429],
  [Code.FailedPrecondition]: ['failed_precondition', 400],
  [Code.Aborted]: ['aborted', 409],
  [Code.OutOfRange]: ['out_of_range', 400],
  [Code.Unimplemented]: ['unimplemented', 501],
  [Code.Internal]: ['internal', 500],
  [Code.Unavailable]: ['unavailable', 503],
  [Code.DataLoss]: ['data_loss', 500],
  [Code.Unauthenticated]: ['unauthorized', 401],
};

/**
 * Answers the `LanePaymentsError` of a failed service call. `Unauthenticated` becomes `unauthorized` with status
 * 401; any other RPC status keeps its name. The message is `<code>: <message of the server>`, and the cause is the
 * cause of the RPC error, never the RPC error itself.
 */
export function laneApiErrorOf(err: unknown): LanePaymentsError {
  const e = ConnectError.from(err);
  const [code, status] = RPC_ERROR[e.code];
  return new LanePaymentsError(status, `${code}: ${e.rawMessage}`, undefined, {code, cause: e.cause});
}

const REFUSAL_STATUS: Record<Exclude<RefusalCode | RequestErrorCode, 'unauthorized'>, number> = {
  invalid_request: 400,
  not_found: 404,
  caller_unauthenticated: 401,
  owner_mismatch: 403,
  checkout_not_approved: 409,
  quote_empty: 409,
  quote_frozen: 409,
  quote_line_items_conflict: 409,
  checkout_closed: 409,
  tool_contract_changed: 409,
  tool_arguments_changed: 409,
  approval_replayed: 409,
  store_conflict: 409,
  payment_receipt_missing: 422,
  payment_receipt_invalid: 422,
  processor_not_accepted: 422,
  line_item_unavailable: 422,
  quote_changed: 422,
  approval_expired: 422,
  environment_mismatch: 422,
  buyer_fields_missing: 422,
  buyer_identity_mismatch: 422,
  charge_invalid: 422,
  quote_not_frozen: 409,
  wallet_not_accepted: 422,
  instrument_declined: 402,
  rejection_receipt_missing: 422,
  dispute_open: 409,
  top_up_declined: 409,
  budget_below_total: 409,
};

/**
 * Answers the `LanePaymentsError` of a refusal that a catalog, identity or processor call throws: `code` is the
 * refusal code string, `body` is `{code, message}`, the message is `<code>: <message>`, and `status` is the HTTP
 * status that the refusal code maps to, such as 404 for `not_found` and 409 for `checkout_closed`.
 */
export const refusedError = (r: ProtoRefusal | {code: keyof typeof REFUSAL_STATUS; message: string}): LanePaymentsError => {
  const code = typeof r.code === 'number' ? refusalCodeCodec.fromProto(r.code, 'refusal.code') : r.code;
  return new LanePaymentsError(REFUSAL_STATUS[code], `${code}: ${r.message}`, {code, message: r.message}, {code});
};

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

/** One client of each `mcp_payments.processor.v1` service. Each method throws `LanePaymentsError`, never a `ConnectError`. */
export type ProcessorClients = {
  readonly [K in keyof typeof SERVICES]: RpcClient<(typeof SERVICES)[K]>;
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
 * directly. Each method throws `LanePaymentsError` for an RPC error.
 */
export function processorClients(transport: Transport): ProcessorClients {
  return Object.fromEntries(Object.entries(SERVICES).map(([key, service]) => [key, rpcClient(service, transport)])) as ProcessorClients;
}

/** The `outcome` of a response: one member of a oneof, or none. */
type Outcome = {case: string | undefined; value?: unknown};

/** The members of `outcome` that are an answer: every member but `refusal`. */
export type Answer<O extends Outcome> = Exclude<O, {case: 'refusal' | undefined}>;

/** Throws the `LanePaymentsError` of a response with no `outcome` member, which no Lane service answers. */
export const noOutcome = (): LanePaymentsError => new LanePaymentsError(500, 'internal: Lane answered with no outcome', undefined, {code: 'internal'});

/**
 * Answers the answer member of `outcome`. Throws `refusedError` for a refusal, and `LanePaymentsError` with code
 * `internal` when the response has no member.
 */
export function answerOf<O extends Outcome>(outcome: O): Answer<O> {
  if (outcome.case === undefined) throw noOutcome();
  if (outcome.case === 'refusal') throw refusedError(outcome.value as ProtoRefusal);
  return outcome as Answer<O>;
}
