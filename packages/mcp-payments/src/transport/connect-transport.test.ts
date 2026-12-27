import {Code, ConnectError} from '@connectrpc/connect';
import {AuthScheme} from '@getonlane/mcp-payments-proto/registry/v1';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {API_VERSION, API_VERSION_HEADER, LANE_USER_AGENT} from '../definitions.js';
import {QuoteService, CheckoutService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {PAYMENT_PROCESSOR_SERVICES} from './services.js';
import {BACKOFF, RPC_ATTEMPT_TIMEOUT_MS} from '../lib/common.js';
import {channelFor, LanePaymentsError, processorClients} from './connect.js';
import {LANE_PROCESSOR, LANE_WALLET, type Provider} from './providers.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const CLIENT_ID = 'mcpc_transport';
const CLIENT_SECRET = 'mcps_test_transport';
const EXPECTED_BASIC = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
const ACTOR = {type: {case: 'merchant' as const, value: {}}};

const served = () =>
  laneMock((router) => {
    router
      .service(CheckoutService, {
        getCheckout: async () => ({outcome: {case: 'read', value: {}}}),
      })
      .service(QuoteService, {
        addQuoteLine: async (req) => ({outcome: {case: 'quote', value: {quoteId: req.quoteId}}}),
      });
  });

function failing(status: number, body: object | string, after?: typeof fetch) {
  const urls: string[] = [];
  let left = after ? 1 : Infinity;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    if (left-- <= 0 && after) return after(input, init);
    const json = typeof body === 'object';
    return new Response(json ? JSON.stringify(body) : body, {status, headers: {'content-type': json ? 'application/json' : 'text/plain'}});
  }) as typeof fetch;
  return {fetch: fetchImpl, urls};
}

const rpcOver = (fetchImpl: typeof fetch) =>
  processorClients(channelFor(LANE_PROCESSOR, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl}));

async function settle<T>(p: Promise<T>): Promise<T> {
  const done = p.then(
    (v) => ({v}),
    (e: unknown) => ({e}),
  );
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(RPC_ATTEMPT_TIMEOUT_MS + BACKOFF.maxDelayMs * 2);
  const r = (await done) as {v?: T; e?: unknown};
  if ('e' in r) throw r.e;
  return r.v as T;
}

describe('the HTTP transport', () => {
  it('posts each call in binary to <api host>/<package>.<Service>/<Method> with the three Lane headers', async () => {
    const {fetch, sent} = served();
    const res = await rpcOver(fetch).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    expect(res.outcome.case).toBe('read');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://pay.getonlane.com/mcp_payments.merchant.v1.CheckoutService/GetCheckout');
    expect(sent[0]!.method).toBe('POST');
    expect(sent[0]!.headers.get('content-type')).toBe('application/proto');
    expect(sent[0]!.headers.get('authorization')).toBe(EXPECTED_BASIC);
    expect(sent[0]!.headers.get('user-agent')).toBe(LANE_USER_AGENT);
    expect(sent[0]!.headers.get(API_VERSION_HEADER)).toBe(API_VERSION);
  });

  it('sends the headers on every call, and trims the client credentials', async () => {
    const {fetch, sent} = served();
    const rpc = processorClients(
      channelFor(LANE_PROCESSOR, {clientId: `  ${CLIENT_ID} `, clientSecret: ` ${CLIENT_SECRET}  `, fetchImpl: fetch}),
    );
    await rpc.checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR});
    await rpc.quote.addQuoteLine({quoteId: 'c', actor: {type: {case: 'caller', value: {sub: 's'}}}});
    expect(sent.map((s) => [s.headers.get('authorization'), s.headers.get(API_VERSION_HEADER)])).toEqual([
      [EXPECTED_BASIC, API_VERSION],
      [EXPECTED_BASIC, API_VERSION],
    ]);
  });

  it('refuses an empty clientId or half-specified credentials', () => {
    expect(() => channelFor(LANE_PROCESSOR, {clientId: ' ', clientSecret: CLIENT_SECRET})).toThrow(TypeError);
    expect(() => channelFor(LANE_PROCESSOR, {clientId: CLIENT_ID})).toThrow(TypeError);
  });

  it('opens the channel that a provider describes: its base URL, its version header and no key when omitted', async () => {
    const urls: string[] = [];
    const headers: Headers[] = [];
    const other: Provider = {...LANE_PROCESSOR, id: 'acme', baseUrl: 'https://pay.acme.example', authScheme: AuthScheme.NONE, apiVersionHeader: 'acme-version'};
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      headers.push(new Headers(init?.headers));
      return new Response(null, {status: 404});
    }) as typeof fetch;
    await processorClients(channelFor(other, {fetchImpl}))
      .lineItem.getLineItem({lineItemId: 'p'})
      .catch(() => null);
    expect(urls).toEqual(['https://pay.acme.example/mcp_payments.merchant.v1.LineItemService/GetLineItem']);
    expect([headers[0]!.get('authorization'), headers[0]!.get('acme-version')]).toEqual([null, API_VERSION]);
  });

  it.each([
    ['role', LANE_WALLET],
    ['protocol', {...LANE_PROCESSOR, protocol: 'grpc'}],
    ['protocol', {...LANE_PROCESSOR, protocol: 'carrier_pigeon'}],
    ['auth_scheme', {...LANE_PROCESSOR, authScheme: 'kerberos'}],
    ['api_version', {...LANE_PROCESSOR, apiVersion: '2027-01-01'}],
    ['api_version_header', {...LANE_PROCESSOR, apiVersionHeader: ' '}],
    ['base_url', {...LANE_PROCESSOR, baseUrl: 'not a url'}],
    ['base_url', {...LANE_PROCESSOR, baseUrl: 'http://pay.acme.example'}],
  ] as const)('refuses a provider whose %s it cannot use, with a TypeError that names the field', (field, provider) => {
    expect(() => channelFor(provider as Provider, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET})).toThrow(new RegExp(field));
    expect(() => channelFor(provider as Provider, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET})).toThrow(TypeError);
  });
});

describe('the retry rule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const unavailable = {code: 'unavailable', message: 'down'};

  it('retries a read on Unavailable, at most BACKOFF.maxRetries times, then throws', async () => {
    const {fetch, urls} = failing(503, unavailable);
    const err = await settle(rpcOver(fetch).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).toMatchObject({code: 'unavailable', status: 503});
    expect(urls).toHaveLength(BACKOFF.maxRetries + 1);
  });

  it('answers a read that succeeds after one retry', async () => {
    const {fetch: ok} = served();
    const {fetch, urls} = failing(503, unavailable, ok);
    const res = await settle(rpcOver(fetch).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR}));
    expect(res.outcome.case).toBe('read');
    expect(urls).toHaveLength(2);
  });

  it('retries a network failure of a read', async () => {
    const {fetch: ok} = served();
    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (calls++ === 0) throw new TypeError('fetch failed');
      return ok(input, init);
    }) as typeof fetch;
    const res = await settle(rpcOver(fetchImpl).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR}));
    expect([res.outcome.case, calls]).toEqual(['read', 2]);
  });

  it('never retries a write without an idempotency key', async () => {
    const {fetch, urls} = failing(503, unavailable);
    const err = await settle(rpcOver(fetch).quote.addQuoteLine({quoteId: 'c', actor: {type: {case: 'caller', value: {sub: 's'}}}})).catch((e: unknown) => e);
    expect(err).toMatchObject({code: 'unavailable'});
    expect(urls).toHaveLength(1);
  });

  const settling = () =>
    laneMock((router) => {
      router.service(CheckoutService, {
        openCheckout: async () => ({outcome: {case: 'approvalRequired', value: {checkoutId: 'chk_1'}}}),
        closeCheckout: async (req) => ({outcome: {case: 'closed', value: {checkoutId: req.checkoutId, orderId: req.orderId}}}),
        cancelCheckout: async (req) => ({outcome: {case: 'cancelled', value: {checkoutId: req.checkoutId}}}),
        updateCheckoutReceipt: async (req) => ({outcome: {case: 'delivered', value: {checkoutId: req.checkoutId}}}),
      });
    });

  type Settling = (rpc: ReturnType<typeof rpcOver>) => Promise<{outcome: {case: string | undefined}}>;
  it.each<[string, Settling, string]>([
    ['OpenCheckout', (rpc) => rpc.checkout.openCheckout({checkoutId: 'chk_1', actor: ACTOR}), 'approvalRequired'],
    ['CloseCheckout', (rpc) => rpc.checkout.closeCheckout({checkoutId: 'chk_1', actor: ACTOR, orderId: 'ord_chk_1'}), 'closed'],
    ['CancelCheckout', (rpc) => rpc.checkout.cancelCheckout({checkoutId: 'chk_1', actor: ACTOR}), 'cancelled'],
    ['UpdateCheckoutReceipt', (rpc) => rpc.checkout.updateCheckoutReceipt({checkoutId: 'chk_1', actor: ACTOR, proofHash: `sha256:${'a'.repeat(64)}`}), 'delivered'],
  ])('retries %s after one unavailable answer because it is IDEMPOTENT', async (rpcName, call, answered) => {
    const {fetch: ok} = settling();
    const {fetch, urls} = failing(503, unavailable, ok);
    const res = await settle(call(rpcOver(fetch)));
    expect(res.outcome.case).toBe(answered);
    expect(urls).toEqual([0, 1].map(() => `https://pay.getonlane.com/mcp_payments.merchant.v1.CheckoutService/${rpcName}`));
  });

  it('re-evaluates dynamic auth headers on each retry attempt so retries carry fresh tokens and drop stale headers', async () => {
    const {fetch: ok} = served();
    const seen: {auth: string | null; attemptHeader: string | null; firstOnly: string | null}[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        auth: headers.get('authorization'),
        attemptHeader: headers.get('x-attempt'),
        firstOnly: headers.get('x-first-only'),
      });
      if (seen.length === 1) return new Response(JSON.stringify(unavailable), {status: 503, headers: {'content-type': 'application/json'}});
      return ok(input, init);
    }) as typeof fetch;
    let calls = 0;
    const rpc = processorClients(
      channelFor(LANE_PROCESSOR, {
        fetchImpl,
        headers: () => {
          calls++;
          return {
            authorization: `Bearer tok_${calls}`,
            'x-attempt': String(calls),
            ...(calls === 1 ? {'x-first-only': 'yes'} : {}),
          };
        },
      }),
    );
    expect((await settle(rpc.checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR}))).outcome.case).toBe('read');
    expect(calls).toBe(2);
    expect(seen).toEqual([
      {auth: 'Bearer tok_1', attemptHeader: '1', firstOnly: 'yes'},
      {auth: 'Bearer tok_2', attemptHeader: '2', firstOnly: null},
    ]);
  });

  it('retries a write that carries an idempotency key, and an IDEMPOTENT rpc', async () => {
    const keyed = failing(503, unavailable);
    await settle(rpcOver(keyed.fetch).quote.addQuoteLine({quoteId: 'c', idempotencyKey: 'k1', actor: {type: {case: 'caller', value: {sub: 's'}}}})).catch(() => null);
    expect(keyed.urls).toHaveLength(BACKOFF.maxRetries + 1);
    const blank = failing(503, unavailable);
    await settle(rpcOver(blank.fetch).quote.addQuoteLine({quoteId: 'c', idempotencyKey: ' ', actor: {type: {case: 'caller', value: {sub: 's'}}}})).catch(() => null);
    expect(blank.urls).toHaveLength(1);
    const batch = failing(503, unavailable);
    await settle(
      processorClients(channelFor(LANE_PROCESSOR, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: batch.fetch})).billing.emitCharges({
        charges: [],
      }),
    ).catch(() => null);
    expect(batch.urls).toHaveLength(BACKOFF.maxRetries + 1);
    const archive = failing(503, unavailable);
    await settle(rpcOver(archive.fetch).lineItem.archiveLineItem({lineItemId: 'p'})).catch(() => null);
    expect(archive.urls).toHaveLength(BACKOFF.maxRetries + 1);
  });

  it('never retries an answer that is not the Connect protocol, and maps it to internal', async () => {
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts++;
      return new Response('{}', {status: 200, headers: {'content-type': 'application/json'}});
    }) as typeof fetch;
    const err = await settle(rpcOver(fetchImpl).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR})).catch((e: unknown) => e);
    expect(err).toMatchObject({name: 'LanePaymentsError', code: 'internal'});
    expect(attempts).toBe(1);
  });

  it('never retries Unauthenticated, and maps it to what a 401 produced before', async () => {
    const {fetch, urls} = failing(401, {code: 'unauthenticated', message: 'unknown API key'});
    const err = await settle(rpcOver(fetch).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR})).catch((e: unknown) => e);
    expect(urls).toHaveLength(1);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).not.toBeInstanceOf(ConnectError);
    expect(err).toMatchObject({code: 'unauthorized', status: 401, message: 'unauthorized: unknown API key'});
  });

  it('aborts an attempt after RPC_ATTEMPT_TIMEOUT_MS, retries a read, and throws deadline_exceeded at the end', async () => {
    let attempts = 0;
    const hanging = ((_input: string | URL | Request, init?: RequestInit) => {
      attempts++;
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    }) as typeof fetch;
    const err = await settle(rpcOver(hanging).checkout.getCheckout({checkoutId: 'chk_1', actor: ACTOR})).catch((e: unknown) => e);
    expect(err).toMatchObject({code: 'deadline_exceeded'});
    expect(attempts).toBe(BACKOFF.maxRetries + 1);
    attempts = 0;
    const once = await settle(rpcOver(hanging).quote.addQuoteLine({quoteId: 'c', actor: {type: {case: 'caller', value: {sub: 's'}}}})).catch((e: unknown) => e);
    expect(once).toMatchObject({code: 'deadline_exceeded'});
    expect(attempts).toBe(1);
  });

  it('takes the attempt timeout as an option', async () => {
    let at = -1;
    const start = Date.now();
    const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => {
          at = Date.now() - start;
          reject(init.signal!.reason);
        }),
      )) as typeof fetch;
    const rpc = processorClients(
      channelFor(LANE_PROCESSOR, {clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetchImpl: hanging, attemptTimeoutMs: 1000}),
    );
    await settle(rpc.quote.addQuoteLine({quoteId: 'c', actor: {type: {case: 'caller', value: {sub: 's'}}}})).catch(() => null);
    expect(at).toBe(1000);
  });
});

describe('the error of a service client', () => {
  it.each([
    [500, {code: 'internal', message: 'boom'}, 'internal', 500],
    [404, 'no route', 'unimplemented', 501],
    [403, {code: 'permission_denied', message: 'no'}, 'permission_denied', 403],
  ])('maps HTTP %s to one LanePaymentsError with a stable code', async (status, body, code, httpStatus) => {
    const {fetch} = failing(status, body);
    const err = await rpcOver(fetch).quote.addQuoteLine({quoteId: 'c', actor: {type: {case: 'caller', value: {sub: 's'}}}}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).not.toBeInstanceOf(ConnectError);
    expect(err).toMatchObject({code, status: httpStatus});
    expect((err as Error).message.startsWith(`${code}: `)).toBe(true);
  });

  it('keeps the network failure as the cause', async () => {
    const down = new TypeError('fetch failed');
    const fetchImpl = (async () => {
      throw down;
    }) as typeof fetch;
    const err = await rpcOver(fetchImpl).quote.addQuoteLine({quoteId: 'c', actor: {type: {case: 'caller', value: {sub: 's'}}}}).catch((e: unknown) => e);
    expect(err).toMatchObject({code: 'unavailable', cause: down});
  });

  it('maps a ConnectError of any service, not only the one that was called', async () => {
    const rpc = processorClients({
      unary: () => Promise.reject(new ConnectError('slow', Code.DeadlineExceeded)),
      stream: () => Promise.reject(new Error('no stream')),
    });
    for (const call of [() => rpc.billing.emitCharge({checkoutId: 'chk', lineItemId: 'p'}), () => rpc.processorCheckout.getCheckout({checkoutId: 'chk'})]) {
      await expect(call()).rejects.toMatchObject({name: 'LanePaymentsError', code: 'deadline_exceeded', status: 504});
    }
    expect(Object.keys(rpc).sort()).toEqual([
      'billing',
      'checkout',
      'dispute',
      'identity',
      'lineItem',
      'mandateSigning',
      'processorBilling',
      'processorCheckout',
      'processorDispute',
      'quote',
    ]);
    expect(CheckoutService.methods.map((m) => m.localName).every((n) => typeof (rpc.checkout as Record<string, unknown>)[n] === 'function')).toBe(true);
    expect(Object.values(PAYMENT_PROCESSOR_SERVICES).flatMap((s) => s.methods)).toHaveLength(12);
  });
});
