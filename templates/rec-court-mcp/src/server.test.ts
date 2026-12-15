import {createHash, createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {create, type DescService} from '@bufbuild/protobuf';
import {timestampFromMs} from '@bufbuild/protobuf/wkt';
import {createConnectRouter, type ServiceImpl} from '@connectrpc/connect';
import {createFetchHandler} from '@connectrpc/connect/protocol';
import {
  BuyerField,
  RefusalCode,
  type LineItem as ProtoLineItem,
} from '@getonlane/mcp-payments-proto/common/v1';
import {
  AttributionStatus,
  BillingService,
  CartSchema,
  CartService,
  CheckoutService,
  CheckoutSessionStatus,
  CheckoutState,
  CloseStatus,
  DisputeEvidenceStatus,
  DisputeService,
  PaymentAuthorizedSchema,
  PaymentRequiredSchema,
  ReversalStatus,
  SavePaymentMethodMode,
  type CartEntry as ProtoCartEntry,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {
  LANE_PROCESSOR,
  computeProofHash,
  generateLaneKeyPair,
  type CallerIdentity,
  type JsonValue,
  type LaneKeyPair,
} from '@getonlane/mcp-payments';
import {SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {createRecCourtServer} from './app.js';
import {BrowserUseClient, extractRecSessionFromCdp, type CdpSocketLike} from './browser-use.js';
import {authenticateRequest, callerFromVerifiedToken} from './caller.js';
import {readTemplateConfig} from './config.js';
import {createRecCourtBackend, formatCourtSlotLineItemId} from './courts.js';
import {parseIsoDate, serializeBrackets, serializeJsonObjects, sqlLocalTimestamp} from './rec-api.js';
import {MCP_APP_MIME_TYPE, REC_COURT_UI_RESOURCES} from './ui.js';

const RESOURCE = new URL('https://courts.template.example/mcp');
const PROCESSOR_CLIENT = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const WEBHOOK_SECRET = `whsec_${Buffer.alloc(32, 'rec_court').toString('base64')}`;
const ALICE: CallerIdentity = {sub: 'user_alice', clientResource: 'https://agent.example/alice'};
const BOB: CallerIdentity = {sub: 'user_bob', clientResource: 'https://agent.example/bob'};
const FIXED_NOW = new Date('2026-12-14T18:00:00.000Z');

const REC_USER_ID = '22222222-3333-4444-8555-666666666666';
const SAVED_PM_ID = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const DOLORES_ID = '95745483-6b38-4e99-8ba2-a3e23cda8587';
const COURT_1_ID = '8ad0975e-9498-4bca-8832-26368ca54de7';
const COURT_1_SPORT_ID = '65751cfa-31f5-4e0f-a5db-5bc2079f4ac0';
const COURT_3_ID = '8558e246-8498-4e0d-9c3d-5b7f67dab894';
const COURT_3_SPORT_ID = '33333333-4444-4555-8666-777777777777';
const COURT_4_ID = 'fe8a8934-5910-4ec8-923a-9fe69282936c';
const TENNIS_SPORT_ID = 'bd745b6e-1dd6-43e2-a69f-06f094808a96';
const PICKLEBALL_SPORT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

type MockSession = {
  ownerSub: string;
  lines: ProtoCartEntry[];
  frozenFor?: string;
};

type MockCheckout = {
  checkoutId: string;
  sessionId: string;
  ownerSub: string;
  tool: string;
  state: CheckoutState;
  lineItems: ProtoLineItem[];
  maximumTotalCents: bigint;
  cartHash: string;
  cartMandateJws: string;
  paymentMandateJws?: string;
  paymentReceiptJws?: string;
  buyerEmail?: string;
  orderId?: string;
  proofHash?: string;
  cancelledReason?: string;
};

async function signCompactJwt(
  keyPair: LaneKeyPair,
  typ: string,
  claims: Record<string, unknown>,
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({alg: keyPair.alg ?? 'ES256', kid: keyPair.kid, typ})
    .sign(keyPair.privateKey);
}

function fixedCentsOf(line: ProtoLineItem): bigint {
  return line.price?.type.case === 'fixed' ? line.price.type.value.amountCents : 0n;
}

function sha256Hex(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/**
 * In-memory Chrome DevTools Protocol WebSocket stub for testing `extractRecSessionFromCdp` with zero network access.
 */
function createMockCdpSocketFactory(opts: {
  readonly pageUrl?: string;
  readonly signedIn?: boolean;
  readonly idToken?: string;
  readonly refreshToken?: string;
  readonly localId?: string;
  readonly email?: string;
  readonly firebaseApiKey?: string;
  readonly requireTargetAttach?: boolean;
} = {}) {
  const cdpCalls: Array<{url: string; method: string; params: Record<string, unknown>; sessionId?: string}> = [];
  const pageUrl = opts.pageUrl ?? 'https://www.rec.us/locations?regionId=51cad8df-4985-4c09-ba5e-c7893f672c26';

  const factory = (url: string): CdpSocketLike => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (type: string, event: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    };

    const socket: CdpSocketLike = {
      readyState: 0,
      addEventListener(type, listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      send(raw) {
        const msg = JSON.parse(raw) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        cdpCalls.push({url, method: msg.method, params: msg.params ?? {}, sessionId: msg.sessionId});
        let result: Record<string, unknown> = {};
        if (msg.method === 'Target.getTargets') {
          result = {
            targetInfos: [{targetId: 'target_rec_1', type: 'page', url: pageUrl}],
          };
        } else if (msg.method === 'Target.attachToTarget') {
          result = {sessionId: 'cdp_sess_1'};
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '');
          if (expr === 'location.href') {
            result = {result: {type: 'string', value: pageUrl}};
          } else if (opts.signedIn !== false) {
            result = {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  pageUrl,
                  session: {
                    idToken: opts.idToken ?? 'fb_id_token_1',
                    refreshToken: opts.refreshToken ?? 'fb_refresh_1',
                    localId: opts.localId ?? 'fb_user_1',
                    email: opts.email ?? 'operator@example.com',
                    expiresAtMs: FIXED_NOW.getTime() + 3_600_000,
                    firebaseApiKey: opts.firebaseApiKey ?? 'test-firebase-key',
                  },
                },
              },
            };
          } else {
            result = {
              result: {
                type: 'object',
                value: {ok: false, reason: 'not_signed_in', pageUrl},
              },
            };
          }
        }
        queueMicrotask(() => {
          emit('message', {data: JSON.stringify({id: msg.id, result})});
        });
      },
      close() {
        socket.readyState = 3;
      },
    };

    queueMicrotask(() => {
      socket.readyState = 1;
      emit('open', {});
    });
    return socket;
  };

  return {factory, cdpCalls};
}

/**
 * Self-contained in-process mock of `api.rec.us`, Firebase Identity Toolkit, local Chromium DevTools discovery,
 * and Browser Use Cloud v4. Runs with zero network access while matching live contracts.
 */
function createMockRecAndBrowserUse(opts: {
  readonly court1PriceCents?: number;
  readonly court3PriceCents?: number;
  readonly slotTakenOnHold?: boolean;
  readonly browserUseCommitSuccess?: boolean;
  readonly browserUseRehearsalSuccess?: boolean;
  readonly smsVerifiedFresh?: boolean;
  readonly useScheduleFallback?: boolean;
  readonly hasSavedCardOnFile?: boolean;
  readonly savedPaymentMethodId?: string;
  readonly payOrderStatus?: string;
} = {}) {
  let court1PriceCents = opts.court1PriceCents ?? 750;
  const court3PriceCents = opts.court3PriceCents ?? 500;
  let smsVerifiedAt = opts.smsVerifiedFresh ? new Date(FIXED_NOW.getTime() - 60_000).toISOString() : null;
  const holds: Array<{body: Record<string, unknown>; itemId: string; orderId: string}> = [];
  const paidOrders: Array<{orderId: string; body: Record<string, unknown>}> = [];
  const releasedItems: string[] = [];
  const cancelledBookings: string[] = [];
  const liveBookings: Array<Record<string, unknown>> = [];
  const browserUseRuns: Array<{id: string; request: Record<string, unknown>; statusCalls: number}> = [];
  const hostedBrowsers: Array<{id: string; request: Record<string, unknown>; stopped: boolean}> = [];
  const smsEvents: Array<{action: 'send' | 'verify'; code?: string}> = [];
  let holdSeq = 0;
  let runSeq = 0;
  let browserSeq = 0;
  const savedPmId = opts.savedPaymentMethodId ?? SAVED_PM_ID;

  const doloresLocation = () => ({
    id: DOLORES_ID,
    name: 'Dolores',
    organizationId: '17380e28-7e02-4b52-82c5-fab18557fd7a',
    timezone: 'America/Los_Angeles',
    formattedAddress: '3753 18th St, San Francisco, CA 94114, USA',
    hoursOfOperation: '7:00am - 9:00pm',
    defaultReservationWindow: 7,
    reservationReleaseTimeLocal: '08:00:00',
    images: {detail: {url: 'https://images.example/dolores.jpg'}},
    courts: [
      {
        id: COURT_1_ID,
        courtNumber: 'Court 1',
        isInstantBookable: true,
        allowedReservationDurations: {minutes: [30, 60, 90]},
        slots: [{type: 'PRIVATE', dayOfWeek: 2, openFrom: '07:30:00', openTo: '21:00:00'}],
        siteActivities: [{id: COURT_1_SPORT_ID, activityId: TENNIS_SPORT_ID, name: 'Tennis'}],
        sports: [{id: 'legacy-sport-join-id', courtId: COURT_1_ID, sportId: TENNIS_SPORT_ID, price: 0}],
        config: {
          bookingPolicies: [
            {
              type: 'fixed-slots',
              isActive: true,
              slots: [
                {dayOfWeek: 2, startTimeLocal: '12:00:00', endTimeLocal: '13:30:00'},
                {dayOfWeek: 2, startTimeLocal: '16:30:00', endTimeLocal: '18:00:00'},
              ],
            },
          ],
        },
        availableSlots: opts.useScheduleFallback
          ? []
          : [
              '2026-12-15 12:00:00',
              '2026-12-15 12:30:00',
              '2026-12-15 13:00:00',
              '2026-12-15 16:30:00',
              '2026-12-15 17:00:00',
              '2026-12-15 17:30:00',
            ],
      },
      {
        id: COURT_3_ID,
        courtNumber: 'Court 3',
        isInstantBookable: true,
        allowedReservationDurations: {minutes: [60]},
        slots: [{type: 'PRIVATE', dayOfWeek: 2, openFrom: '07:00:00', openTo: '21:00:00'}],
        sports: [{id: COURT_3_SPORT_ID, courtId: COURT_3_ID, sportId: PICKLEBALL_SPORT_ID, price: 0}],
        availableSlots: opts.useScheduleFallback ? [] : ['2026-12-15 09:00:00', '2026-12-15 09:30:00'],
      },
      {
        id: COURT_4_ID,
        courtNumber: 'Court 4',
        isInstantBookable: false,
        allowedReservationDurations: {minutes: []},
        slots: [],
        sports: [{id: '44444444-5555-4666-8777-888888888888', courtId: COURT_4_ID, sportId: TENNIS_SPORT_ID, price: 0}],
        availableSlots: [],
      },
    ],
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);

    if (url.hostname === 'identitytoolkit.googleapis.com' && url.pathname.endsWith('accounts:signInWithPassword')) {
      const body = (await req.json()) as Record<string, unknown>;
      return json({
        idToken: 'fb_id_token_1',
        refreshToken: 'fb_refresh_1',
        localId: 'fb_user_1',
        email: body.email ?? 'operator@example.com',
        expiresIn: '3600',
      });
    }

    if (url.hostname === 'securetoken.googleapis.com' && url.pathname === '/v1/token') {
      const body = (await req.json()) as Record<string, unknown>;
      if (body.refresh_token !== 'fb_refresh_1') {
        return json({error: {message: 'INVALID_REFRESH_TOKEN'}}, 400);
      }
      return json({
        id_token: 'fb_id_token_1',
        refresh_token: 'fb_refresh_1',
        user_id: 'fb_user_1',
        expires_in: '3600',
      });
    }

    if (url.hostname === '127.0.0.1' && url.port === '9222') {
      if (req.method === 'GET' && url.pathname === '/json/list') {
        return json([
          {
            id: 'page_rec_1',
            type: 'page',
            url: 'https://www.rec.us/locations?regionId=51cad8df-4985-4c09-ba5e-c7893f672c26',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page_rec_1',
          },
        ]);
      }
      if (req.method === 'GET' && url.pathname === '/json/version') {
        return json({
          Browser: 'Chrome/147.0.0.0',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        });
      }
    }

    if (url.hostname === 'api.rec.us') {
      if (req.headers.get('origin') !== 'https://www.rec.us' || req.headers.get('sec-fetch-mode') !== 'cors') {
        return new Response('<html>403 Forbidden</html>', {status: 403, headers: {'content-type': 'text/html'}});
      }

      if (req.method === 'GET' && url.pathname === '/v1/sports') {
        return json([
          {id: TENNIS_SPORT_ID, name: 'Tennis'},
          {id: PICKLEBALL_SPORT_ID, name: 'Pickleball'},
        ]);
      }

      if (req.method === 'GET' && url.pathname === '/v1/locations/availability') {
        return json([{location: doloresLocation()}]);
      }

      if (req.method === 'GET' && url.pathname === `/v1/locations/${DOLORES_ID}`) {
        return json({location: doloresLocation()});
      }

      if (req.method === 'GET' && url.pathname.startsWith('/v1/locations/') && url.pathname.endsWith('/schedule')) {
        return json({
          dates: {
            '20261215': [
              {
                courtNumber: 'Court 1',
                sports: [{id: TENNIS_SPORT_ID, name: 'Tennis'}],
                schedule: {
                  '07:30, 09:00': {referenceType: 'RESERVATION', referenceId: 'res_existing_1'},
                  '12:00, 13:30': {referenceType: 'RESERVABLE'},
                },
              },
            ],
          },
        });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/v1/locations/')) {
        return json({type: 'E_NOT_FOUND', message: 'Location not found', obstructions: []}, 404);
      }

      if (req.method === 'GET' && url.pathname === '/v1/price') {
        const siteId = url.searchParams.get('siteId');
        const cents = siteId === COURT_1_ID ? court1PriceCents : siteId === COURT_3_ID ? court3PriceCents : 0;
        return json({price: cents, discountedPrice: null, currency: 'USD'});
      }

      if (req.headers.get('authorization') !== 'Bearer fb_id_token_1') {
        return json({type: 'E_UNAUTHORIZED', message: 'Unauthorized', obstructions: []}, 401);
      }

      if (req.method === 'GET' && url.pathname === '/v1/users/me') {
        return json({
          data: {
            id: REC_USER_ID,
            firebaseUserId: 'fb_user_1',
            email: 'operator@example.com',
            firstName: 'Alex',
            lastName: 'Player',
          },
        });
      }

      if (req.method === 'GET' && url.pathname === `/v1/users/${REC_USER_ID}/has-card-on-file`) {
        return json({data: {hasCardOnFile: Boolean(opts.hasSavedCardOnFile)}});
      }

      if (req.method === 'GET' && url.pathname === `/v1/users/${REC_USER_ID}/payment-methods`) {
        return json({
          data: opts.hasSavedCardOnFile
            ? [
                {
                  id: savedPmId,
                  archivedAt: null,
                  isTransient: false,
                  provider: 'stripe',
                  referenceId: 'pm_test_1',
                  priority: 1,
                  displayData: {type: 'card', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2029},
                },
              ]
            : [],
        });
      }

      if (req.method === 'GET' && url.pathname === '/v1/users/household-members') {
        return json([
          {
            id: 'participant_1',
            firebaseUserId: 'fb_user_1',
            lastMobileSmsVerifiedAt: smsVerifiedAt,
          },
        ]);
      }

      if (req.method === 'POST' && url.pathname === '/v1/users/mobile-totp/send') {
        smsEvents.push({action: 'send'});
        return new Response(null, {status: 204});
      }

      if (req.method === 'POST' && url.pathname === '/v1/users/mobile-totp/verify') {
        const body = (await req.json()) as Record<string, unknown>;
        smsEvents.push({action: 'verify', code: String(body.code ?? '')});
        smsVerifiedAt = FIXED_NOW.toISOString();
        return new Response(null, {status: 204});
      }

      if (req.method === 'POST' && url.pathname === '/v1/reservations') {
        if (opts.slotTakenOnHold) {
          return json({type: 'E_CONFLICT', message: 'Court already reserved at this time', obstructions: []}, 409);
        }
        const body = (await req.json()) as Record<string, unknown>;
        const n = ++holdSeq;
        const itemId = `oi_rec_${n}`;
        const orderId = `ord_rec_${n}`;
        holds.push({body, itemId, orderId});
        return json({data: {id: orderId, items: [{id: itemId}]}});
      }

      if (req.method === 'GET' && url.pathname === '/v1/orders/current') {
        return json({
          data: holds.map((h) => ({
            id: h.orderId,
            items: [{id: h.itemId}],
          })),
        });
      }

      if (req.method === 'POST' && url.pathname.startsWith('/v1/orders/') && url.pathname.endsWith('/pay')) {
        const orderId = url.pathname.split('/')[3] ?? '';
        const body = (await req.json()) as Record<string, unknown>;
        paidOrders.push({orderId, body});
        const status = opts.payOrderStatus ?? 'succeeded';
        if (status === 'succeeded') {
          liveBookings.push({
            id: `bk_rec_api_${paidOrders.length}`,
            location: {name: 'Dolores'},
            courtSport: {court: {name: 'Court 1'}},
            startDateTime: '2026-12-15 12:00:00',
            endDateTime: '2026-12-15 13:30:00',
            status: 'confirmed',
          });
        }
        return json({
          data: {
            id: `tx_rec_${paidOrders.length}`,
            status,
            clientSecret: status === 'requires_action' ? 'pi_test_secret_3ds' : null,
          },
        });
      }

      if (req.method === 'DELETE' && url.pathname.startsWith('/v1/order-items/')) {
        releasedItems.push(url.pathname.split('/').pop() ?? '');
        return new Response(null, {status: 204});
      }

      if (
        req.method === 'GET' &&
        (url.pathname === `/v1/users/${REC_USER_ID}/bookings` || url.pathname === '/v1/users/fb_user_1/bookings')
      ) {
        return json({data: liveBookings});
      }

      if (req.method === 'POST' && url.pathname === '/v1/bookings/bulk-cancel') {
        const body = (await req.json()) as {data?: {bookingIds?: string[]}};
        cancelledBookings.push(...(body.data?.bookingIds ?? []));
        return new Response(null, {status: 204});
      }
    }

    if (url.hostname === 'api.browser-use.com') {
      if (req.headers.get('x-browser-use-api-key') !== 'bu_test_key') {
        return json({detail: 'Invalid API key'}, 401);
      }

      if (req.method === 'POST' && url.pathname === '/api/v4/browsers') {
        const body = (await req.json()) as Record<string, unknown>;
        const id = `br_bu_${++browserSeq}`;
        hostedBrowsers.push({id, request: body, stopped: false});
        return json({
          id,
          status: 'running',
          cdpUrl: `wss://cdp.browser-use.example/browser/${id}`,
          liveUrl: `https://live.browser-use.example/browser/${id}`,
          timeoutAt: '2026-12-14T18:15:00.000Z',
        });
      }

      if (req.method === 'PATCH' && url.pathname.startsWith('/api/v4/browsers/')) {
        const id = url.pathname.split('/').pop() ?? '';
        const browser = hostedBrowsers.find((b) => b.id === id);
        if (!browser) return json({detail: 'not found'}, 404);
        browser.stopped = true;
        return json({id, status: 'stopped'});
      }

      if (req.method === 'POST' && url.pathname === '/api/v4/runs') {
        const body = (await req.json()) as Record<string, unknown>;
        const id = `run_bu_${++runSeq}`;
        browserUseRuns.push({id, request: body, statusCalls: 0});
        const isCommit = (body.metadata as Record<string, unknown> | undefined)?.mode === 'commit';
        if (isCommit && opts.browserUseCommitSuccess !== false) {
          liveBookings.push({
            id: `bk_rec_${runSeq}`,
            location: {name: 'Dolores'},
            courtSport: {court: {name: 'Court 1'}},
            startDateTime: '2026-12-15 12:00:00',
            endDateTime: '2026-12-15 13:30:00',
            status: 'confirmed',
          });
        }
        return json({id, status: 'queued'});
      }

      if (req.method === 'GET' && url.pathname.endsWith('/status')) {
        const id = url.pathname.split('/').slice(-2)[0]!;
        const run = browserUseRuns.find((r) => r.id === id);
        if (!run) return json({detail: 'not found'}, 404);
        run.statusCalls += 1;
        return json({status: run.statusCalls >= 1 ? 'completed' : 'running'});
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/v4/runs/')) {
        const id = url.pathname.split('/').pop()!;
        const run = browserUseRuns.find((r) => r.id === id);
        if (!run) return json({detail: 'not found'}, 404);
        const isCommit = (run.request.metadata as Record<string, unknown> | undefined)?.mode === 'commit';
        const output = isCommit
          ? {
              signed_in: true,
              reached_payment_step: true,
              shown_total_cents: court1PriceCents,
              hold_seconds_left: 540,
              saved_payment_method_available: true,
              pay_committed: opts.browserUseCommitSuccess !== false,
              booking_confirmed: opts.browserUseCommitSuccess !== false,
              refusal_reason: opts.browserUseCommitSuccess === false ? 'No saved payment method on file' : null,
            }
          : {
              signed_in: true,
              reached_payment_step: opts.browserUseRehearsalSuccess !== false,
              shown_total_cents: court1PriceCents,
              hold_seconds_left: 550,
              saved_payment_method_available: true,
              pay_committed: false,
              booking_confirmed: false,
              refusal_reason: null,
            };
        return json({id, status: 'completed', output});
      }
    }

    return new Response(`unhandled mock request: ${req.method} ${req.url}`, {status: 404});
  }) as typeof fetch;

  return {
    fetchImpl,
    holds,
    paidOrders,
    releasedItems,
    cancelledBookings,
    browserUseRuns,
    hostedBrowsers,
    smsEvents,
    setCourt1PriceCents: (cents: number) => {
      court1PriceCents = cents;
    },
  };
}

/**
 * Self-contained in-process mock of Lane's `CartService`, `CheckoutService`, `BillingService`, and `DisputeService`
 * preserving `CartMandate.line_items[].extensions`.
 */
async function createMockLaneProcessor() {
  const [merchantKey, walletKey, processorKey] = await Promise.all([
    generateLaneKeyPair({kid: 'rec-m-1'}),
    generateLaneKeyPair({kid: 'rec-w-1'}),
    generateLaneKeyPair({kid: 'rec-p-1'}),
  ]);

  const sessions = new Map<string, MockSession>();
  const checkouts = new Map<string, MockCheckout>();
  const charges: Array<{checkoutId: string; lineItemId?: string; amountCents: bigint; idempotencyKey: string}> = [];
  const closes: Array<{checkoutId: string; orderId: string; proofHash?: string}> = [];
  const cancels: Array<{checkoutId: string; reason?: string}> = [];
  const reversals: Array<{checkoutId: string; idempotencyKey?: string; reason?: string; amountCents: bigint}> = [];
  const disputeEvidence: Array<{disputeId: string; summary: string; canonicalJson: string | null}> = [];
  let seq = 0;

  const sessionKey = (ownerSub: string, sessionId: string) => `${ownerSub}::${sessionId}`;
  const getOrCreateSession = (ownerSub: string, sessionId: string): MockSession => {
    const k = sessionKey(ownerSub, sessionId);
    let session = sessions.get(k);
    if (!session) {
      session = {ownerSub, lines: []};
      sessions.set(k, session);
    }
    return session;
  };

  const toProtoCart = (sessionId: string, session: MockSession) =>
    create(CartSchema, {
      cartId: sessionId,
      currency: 'USD',
      lineItems: session.lines,
      ...(session.frozenFor ? {checkoutId: session.frozenFor} : {}),
    });

  const router = createConnectRouter();
  const mount = <S extends DescService>(service: S, impl: Partial<ServiceImpl<S>>) => {
    const full = Object.fromEntries(
      service.methods.map((m) => [
        m.localName,
        (impl as Record<string, unknown>)[m.localName] ?? (async () => create(m.output)),
      ]),
    );
    router.service(service, full as unknown as Partial<ServiceImpl<S>>);
  };

  mount(CartService, {
    addCartLine: async (req) => {
      const ownerSub = req.caller?.sub ?? '';
      const session = getOrCreateSession(ownerSub, req.cartId);
      if (session.frozenFor) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.AP2_CART_FROZEN, message: 'session is frozen'}}};
      }
      const inline = req.itemRef.case === 'item' ? req.itemRef.value : undefined;
      if (!inline) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'inline item expected'}}};
      }
      const qty = req.quantity ?? 1;
      const existingIdx = session.lines.findIndex((l) => l.lineItem?.id === inline.id);
      if (existingIdx >= 0) {
        const existing = session.lines[existingIdx]!.lineItem!;
        if (!req.idempotencyKey) {
          const prevCents = fixedCentsOf(existing);
          const addCents = req.price?.type.case === 'fixed' ? req.price.type.value.amountCents : 0n;
          session.lines[existingIdx] = {
            ...session.lines[existingIdx]!,
            lineItem: {
              ...existing,
              quantity: existing.quantity + qty,
              price: {
                $typeName: 'mcp_payments.common.v1.LineItemPrice',
                type: {case: 'fixed', value: {$typeName: 'mcp_payments.common.v1.FixedPrice', amountCents: prevCents + addCents}},
              },
            },
          };
        }
      } else {
        session.lines.push({
          $typeName: 'mcp_payments.processor.v1.CartEntry',
          lineItem: {
            $typeName: 'mcp_payments.common.v1.LineItem',
            id: inline.id,
            version: inline.version ?? 1,
            title: inline.title ?? inline.id,
            description: inline.description,
            ...(inline.extensions ? {extensions: inline.extensions} : {}),
            quantity: qty,
            price: req.price,
          },
          requiredBuyerFields: [],
        });
      }
      return {outcome: {case: 'cart', value: toProtoCart(req.cartId, session)}};
    },
    removeCartLine: async (req) => {
      const ownerSub = req.caller?.sub ?? '';
      const session = getOrCreateSession(ownerSub, req.cartId);
      if (session.frozenFor) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.AP2_CART_FROZEN, message: 'session is frozen'}}};
      }
      const idx = session.lines.findIndex((l) => l.lineItem?.id === req.lineItemId);
      if (idx >= 0) {
        const line = session.lines[idx]!.lineItem!;
        if (req.quantity === undefined || req.quantity >= line.quantity) {
          session.lines.splice(idx, 1);
        } else {
          const nextQty = line.quantity - req.quantity;
          const nextCents = (fixedCentsOf(line) * BigInt(nextQty)) / BigInt(line.quantity);
          session.lines[idx] = {
            ...session.lines[idx]!,
            lineItem: {
              ...line,
              quantity: nextQty,
              price: {
                $typeName: 'mcp_payments.common.v1.LineItemPrice',
                type: {case: 'fixed', value: {$typeName: 'mcp_payments.common.v1.FixedPrice', amountCents: nextCents}},
              },
            },
          };
        }
      }
      return {outcome: {case: 'cart', value: toProtoCart(req.cartId, session)}};
    },
    getCart: async (req) => {
      const ownerSub = req.caller?.sub ?? '';
      const session = getOrCreateSession(ownerSub, req.cartId);
      return {outcome: {case: 'cart', value: toProtoCart(req.cartId, session)}};
    },
  });

  mount(CheckoutService, {
    openCheckout: async (req) => {
      const ownerSub = req.caller?.sub ?? '';
      const session = getOrCreateSession(ownerSub, req.cartId);
      if (session.frozenFor) {
        const existing = checkouts.get(session.frozenFor);
        if (existing) {
          if (existing.ownerSub !== ownerSub) {
            return {outcome: {case: 'refusal', value: {code: RefusalCode.AP2_OWNER_MISMATCH, message: 'not owner'}}};
          }
          if (existing.state === CheckoutState.AUTHORIZED) {
            const nowTs = timestampFromMs(Date.now());
            return {
              outcome: {
                case: 'authorized',
                value: create(PaymentAuthorizedSchema, {
                  checkout: {
                    checkoutId: existing.checkoutId,
                    cartId: existing.sessionId,
                    version: 2,
                    state: CheckoutState.AUTHORIZED,
                    updatedAt: nowTs,
                    cartMandateJws: existing.cartMandateJws,
                    approval: {url: `https://checkout.getonlane.com/approve/${existing.checkoutId}`},
                    authorization: {
                      paymentMandateId: `pm_${existing.checkoutId}`,
                      paymentId: `pay_${existing.checkoutId}`,
                      processorClientId: PROCESSOR_CLIENT,
                      authorizedAt: nowTs,
                    },
                  },
                  session: {
                    checkoutId: existing.checkoutId,
                    status: CheckoutSessionStatus.AUTHORIZED,
                    amountCents: existing.maximumTotalCents,
                    currency: 'USD',
                    chargeCount: 0,
                    approvalUrl: `https://checkout.getonlane.com/approve/${existing.checkoutId}`,
                    paymentMandateJws: existing.paymentMandateJws,
                    paymentReceiptJws: existing.paymentReceiptJws,
                    subscriptions: [],
                  },
                  lineItems: existing.lineItems,
                  ...(existing.buyerEmail ? {buyer: {email: existing.buyerEmail}} : {}),
                }),
              },
            };
          }
        }
      }

      const inlineItems: ProtoLineItem[] = req.lineItems.map((l) => {
        const def = l.itemRef.case === 'item' ? l.itemRef.value : undefined;
        const id = def?.id ?? (l.itemRef.case === 'lineItemId' ? l.itemRef.value : 'item');
        return {
          $typeName: 'mcp_payments.common.v1.LineItem',
          id,
          version: def?.version ?? 1,
          title: def?.title ?? id,
          description: def?.description,
          ...(def?.extensions ? {extensions: def.extensions} : {}),
          quantity: l.quantity ?? 1,
          price: l.price,
        };
      });
      const lineItems = inlineItems.length > 0 ? inlineItems : session.lines.map((l) => l.lineItem!).filter(Boolean);
      const maxTotal = lineItems.reduce((sum, l) => sum + fixedCentsOf(l), 0n);
      const checkoutId = `chk_rec_${++seq}`;
      const nowSec = Math.floor(Date.now() / 1000);
      const cartHash = sha256Hex(`${checkoutId}:${req.cartId}:${ownerSub}`);
      const toolName = req.tool ?? '';
      const cartMandateJws = await signCompactJwt(merchantKey, 'ap2+cart+jwt', {
        vct: 'mandate.cart.1',
        iss: RESOURCE.href,
        sub: ownerSub,
        aud: PROCESSOR_CLIENT,
        jti: `cm_${checkoutId}`,
        iat: nowSec,
        exp: nowSec + 900,
        checkout_id: checkoutId,
        cart_hash: cartHash,
        environment: 'sandbox',
        currency: 'USD',
        maximum_total_cents: Number(maxTotal),
        line_items: lineItems.map((l) => ({
          id: l.id,
          version: l.version,
          title: l.title,
          ...(l.description ? {description: l.description} : {}),
          ...(l.extensions ? {extensions: l.extensions} : {}),
          quantity: l.quantity,
          price: {type: 'fixed', amount_cents: Number(fixedCentsOf(l))},
        })),
        tool_call: {tool_name: toolName, args_hash: req.argsHash ?? ''},
        accepted_processors: [PROCESSOR_CLIENT],
        requested_buyer_fields: ['email'],
      });

      const record: MockCheckout = {
        checkoutId,
        sessionId: req.cartId,
        ownerSub,
        tool: toolName,
        state: CheckoutState.AWAITING_APPROVAL,
        lineItems,
        maximumTotalCents: maxTotal,
        cartHash,
        cartMandateJws,
      };
      checkouts.set(checkoutId, record);
      session.frozenFor = checkoutId;

      return {
        outcome: {
          case: 'paymentRequired',
          value: create(PaymentRequiredSchema, {
            merchantMcpUrl: RESOURCE.href,
            tool: toolName,
            checkoutId,
            lineItems,
            maximumTotalCents: maxTotal,
            predictedBudgetCents: maxTotal,
            currency: 'USD',
            requestedBuyerFields: req.requiredBuyerFields.length ? req.requiredBuyerFields : [BuyerField.EMAIL],
            acceptedProcessors: [{processorClientId: PROCESSOR_CLIENT, name: 'Lane Pay'}],
            supportedPaymentMethods: [
              {
                method: {
                  case: 'wallet',
                  value: {
                    name: 'Lane Wallet',
                    description: 'Approve checkout in Lane Wallet',
                    tool: 'lane_wallet.approve_checkout',
                    arguments: {checkoutId},
                  },
                },
              },
              {
                method: {
                  case: 'hostedCard',
                  value: {
                    name: 'Card',
                    description: 'Pay with card',
                    approvalUrl: `https://checkout.getonlane.com/approve/${checkoutId}`,
                    saveCardOption: SavePaymentMethodMode.OPTIONAL,
                  },
                },
              },
            ],
            nextStep: 'Ask the user to approve payment and retry.',
          }),
        },
      };
    },
    getCheckout: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) return {outcome: {case: 'read', value: {}}};
      return {
        outcome: {
          case: 'read',
          value: {
            checkout: {
              checkoutId: record.checkoutId,
              cartId: record.sessionId,
              version: 2,
              state: record.state,
              updatedAt: timestampFromMs(Date.now()),
              cartMandateJws: record.cartMandateJws,
            },
          },
        },
      };
    },
    closeCheckout: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unknown checkout'}}};
      }
      record.state = CheckoutState.CLOSED;
      record.orderId = req.orderId;
      record.proofHash = req.proofHash;
      closes.push({checkoutId: req.checkoutId, orderId: req.orderId, proofHash: req.proofHash});
      const nowSec = Math.floor(Date.now() / 1000);
      const confirmationJws = await signCompactJwt(merchantKey, 'ap2+order+jwt', {
        vct: 'mandate.order.1',
        iss: RESOURCE.href,
        sub: record.ownerSub,
        aud: PROCESSOR_CLIENT,
        jti: `ord_${record.checkoutId}`,
        iat: nowSec,
        exp: nowSec + 900,
        order_id: req.orderId,
        checkout_id: record.checkoutId,
        cart_hash: record.cartHash,
        payment_mandate_id: `pm_${record.checkoutId}`,
        ...(req.proofHash ? {proof_hash: req.proofHash} : {}),
      });
      const attestationJws = req.proofHash
        ? await signCompactJwt(merchantKey, 'ap2+delivery+jwt', {
            vct: 'mandate.delivery.1',
            iss: RESOURCE.href,
            sub: record.ownerSub,
            aud: PROCESSOR_CLIENT,
            jti: `dlv_${record.checkoutId}`,
            iat: nowSec,
            exp: nowSec + 900,
            order_id: req.orderId,
            checkout_id: record.checkoutId,
            cart_hash: record.cartHash,
            proof_hash: req.proofHash,
          })
        : undefined;
      return {
        outcome: {
          case: 'closed',
          value: {
            checkout: {
              checkoutId: record.checkoutId,
              cartId: record.sessionId,
              version: 3,
              state: CheckoutState.CLOSED,
              updatedAt: timestampFromMs(Date.now()),
              cartMandateJws: record.cartMandateJws,
              order: {orderId: req.orderId, confirmationJws},
              ...(attestationJws ? {delivery: {attestationJws}} : {}),
            },
            status: req.proofHash ? CloseStatus.DELIVERED : CloseStatus.CLOSED,
            orderId: req.orderId,
            checkoutId: record.checkoutId,
            cartHash: record.cartHash,
            paymentMandateId: `pm_${record.checkoutId}`,
            paymentId: `pay_${record.checkoutId}`,
            confirmedAt: timestampFromMs(Date.now()),
            ...(req.proofHash ? {proofHash: req.proofHash} : {}),
          },
        },
      };
    },
    cancelCheckout: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unknown checkout'}}};
      }
      record.state = CheckoutState.CANCELLED;
      record.cancelledReason = req.reason;
      cancels.push({checkoutId: req.checkoutId, reason: req.reason});
      return {
        outcome: {
          case: 'cancelled',
          value: {
            checkoutId: record.checkoutId,
            paymentId: `pay_${record.checkoutId}`,
            reason: req.reason,
            checkout: {
              checkoutId: record.checkoutId,
              cartId: record.sessionId,
              version: 3,
              state: CheckoutState.CANCELLED,
              updatedAt: timestampFromMs(Date.now()),
              cartMandateJws: record.cartMandateJws,
            },
          },
        },
      };
    },
    reverseCheckout: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unknown checkout'}}};
      }
      const actorSub = req.actor?.type.case === 'caller' ? req.actor.type.value.sub : '';
      if (actorSub && actorSub !== record.ownerSub) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.AP2_OWNER_MISMATCH, message: 'caller does not own checkout'}}};
      }
      const amount = req.amountCents ?? record.maximumTotalCents;
      const existingReversal = reversals.find(
        (r) => r.checkoutId === req.checkoutId && r.idempotencyKey === req.idempotencyKey,
      );
      if (!existingReversal) {
        reversals.push({
          checkoutId: req.checkoutId,
          idempotencyKey: req.idempotencyKey,
          reason: req.reason,
          amountCents: amount,
        });
      }
      return {
        outcome: {
          case: 'reversed',
          value: {
            reversalId: `rev_${record.checkoutId}`,
            checkoutId: record.checkoutId,
            orderId: record.orderId ?? `ord_${record.checkoutId}`,
            status: ReversalStatus.REVERSED,
            reversedAmountCents: amount,
            paymentId: `pay_${record.checkoutId}`,
            reason: req.reason,
            reversedAt: timestampFromMs(Date.now()),
            duplicate: Boolean(existingReversal),
            checkout: {
              checkoutId: record.checkoutId,
              cartId: record.sessionId,
              version: 4,
              state: CheckoutState.CLOSED,
              updatedAt: timestampFromMs(Date.now()),
              cartMandateJws: record.cartMandateJws,
            },
          },
        },
      };
    },
  });

  mount(BillingService, {
    emitCharge: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unknown checkout'}}};
      }
      const line = record.lineItems.find((l) => l.id === req.lineItemId);
      const amountCents = req.amountCents ?? (line ? fixedCentsOf(line) : 0n);
      const nowSec = Math.floor(Date.now() / 1000);
      const idempotencyKey = req.idempotencyKey ?? '';
      const receiptJws = await signCompactJwt(merchantKey, 'ap2+charge+jwt', {
        vct: 'mandate.charge.1',
        iss: RESOURCE.href,
        jti: `rcp_${idempotencyKey}`,
        iat: nowSec,
        checkout_id: record.checkoutId,
        payment_mandate_id: `pm_${record.checkoutId}`,
        idempotency_key: idempotencyKey,
        ...(req.lineItemId ? {line_item_id: req.lineItemId} : {}),
        amount_cents: Number(amountCents),
      });
      charges.push({
        checkoutId: record.checkoutId,
        lineItemId: req.lineItemId,
        amountCents,
        idempotencyKey,
      });
      return {
        outcome: {
          case: 'recorded',
          value: {
            duplicate: false,
            chargeReceipt: {
              jws: receiptJws,
              receiptId: `rcp_${idempotencyKey}`,
              checkoutId: record.checkoutId,
              paymentMandateId: `pm_${record.checkoutId}`,
              idempotencyKey,
              ...(req.lineItemId ? {lineItemId: req.lineItemId} : {}),
              amountCents,
              issuedAt: timestampFromMs(Date.now()),
            },
          },
        },
      };
    },
  });

  mount(DisputeService, {
    submitDisputeEvidence: async (req) => {
      disputeEvidence.push({
        disputeId: req.disputeId,
        summary: req.summary,
        canonicalJson: req.evidence?.content.case === 'canonicalJson' ? req.evidence.content.value : null,
      });
      return {
        outcome: {
          case: 'receipt',
          value: {
            disputeId: req.disputeId,
            status: DisputeEvidenceStatus.SUBMITTED,
            attributionStatus: AttributionStatus.VERIFIED,
            receivedAt: timestampFromMs(Date.now()),
          },
        },
      };
    },
  });

  const apiOrigin = new URL(LANE_PROCESSOR.baseUrl).origin;
  const handlers = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const handler = url.origin === apiOrigin ? handlers.get(url.pathname) : undefined;
    return handler ? handler(req) : new Response('not found', {status: 404});
  }) as typeof fetch;

  const approveCheckout = async (checkoutId: string, buyerEmail = 'alex@example.com') => {
    const record = checkouts.get(checkoutId);
    if (!record) throw new Error(`unknown checkout ${checkoutId}`);
    const nowSec = Math.floor(Date.now() / 1000);
    record.paymentMandateJws = await signCompactJwt(walletKey, 'mandate+sd-jwt', {
      vct: 'mandate.payment.open.1',
      iss: 'https://id.getonlane.com',
      sub: record.ownerSub,
      aud: PROCESSOR_CLIENT,
      jti: `pm_${checkoutId}`,
      iat: nowSec,
      exp: nowSec + 3600,
      checkout_id: checkoutId,
      environment: 'sandbox',
      constraints: {
        'payment.budget': {max: Number(record.maximumTotalCents), currency: 'USD'},
        'payment.cart_hash': record.cartHash,
      },
      buyer: {email: buyerEmail},
    });
    record.paymentReceiptJws = await signCompactJwt(processorKey, 'ap2+receipt+jwt', {
      vct: 'mandate.receipt.1',
      iss: PROCESSOR_CLIENT,
      sub: record.ownerSub,
      aud: RESOURCE.href,
      jti: `pr_${checkoutId}`,
      iat: nowSec,
      payment_id: `pay_${checkoutId}`,
      payment_mandate_id: `pm_${checkoutId}`,
      amount: {value: Number(record.maximumTotalCents), currency: 'USD'},
      payment_status: {state: 'authorized'},
      payment_method_details: {
        rail: 'card',
        environment: 'sandbox',
        cart_hash: record.cartHash,
        checkout_id: checkoutId,
      },
    });
    record.buyerEmail = buyerEmail;
    record.state = CheckoutState.AUTHORIZED;
  };

  return {fetchImpl, approveCheckout, charges, closes, cancels, reversals, disputeEvidence};
}

function signWebhookHeaders(secret: string, rawBody: string, id = 'msg_rec_1'): Record<string, string> {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64');
  return {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': ts,
    'webhook-signature': `v1,${sig}`,
  };
}

function parseJsonText(result: unknown): Record<string, unknown> {
  const content = (result as {content?: Array<{type?: string; text?: string}>}).content;
  const first = content?.[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error(`Expected text tool content, got ${JSON.stringify(result)}`);
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function connectTestClient(
  appFetch: (request: Request) => Promise<Response>,
  token?: string,
): Promise<Client> {
  const client = new Client({name: 'rec-court-test-client', version: '1.0.0'});
  await client.connect(
    new StreamableHTTPClientTransport(RESOURCE, {
      ...(token ? {requestInit: {headers: {authorization: `Bearer ${token}`}}} : {}),
      fetch: (input, init) => appFetch(new Request(input, init)),
    }),
  );
  return client;
}

function testTokenAuth(req: Request): CallerIdentity | null {
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (token === 'token-alice') return ALICE;
  if (token === 'token-bob') return BOB;
  return null;
}

describe('rec-court-mcp template', () => {
  it('validates startup config for Lane, Rec.us, and Browser Use settings', () => {
    expect(() => readTemplateConfig({})).toThrow(/LANE_CLIENT_ID/);
    const baseLane = {LANE_CLIENT_ID: 'lane_cid_test_1', LANE_CLIENT_SECRET: 'lane_cs_test_1'};
    expect(() => readTemplateConfig({...baseLane, REC_EMAIL: 'a@b.com'})).toThrow(
      /REC_EMAIL and REC_PASSWORD/,
    );
    expect(() =>
      readTemplateConfig({
        ...baseLane,
        BROWSER_USE_API_KEY: 'bu_key',
        BROWSER_USE_MAX_COST_USD: '0',
      }),
    ).toThrow(/BROWSER_USE_MAX_COST_USD/);
    expect(() =>
      readTemplateConfig({...baseLane, REC_API_BASE: 'http://api.rec.us'}),
    ).toThrow(/https/);
    expect(() =>
      readTemplateConfig({...baseLane, REC_CDP_URL: 'http://remote.example:9222'}),
    ).toThrow(/REC_CDP_URL/);
    expect(() =>
      readTemplateConfig({...baseLane, REC_CDP_URL: 'ws://remote.example:9222'}),
    ).toThrow(/REC_CDP_URL/);

    const full = readTemplateConfig({
      ...baseLane,
      LANE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      RESOURCE: 'https://courts.example.com/mcp',
      PORT: '4040',
      REC_ORG_SLUG: 'san-francisco-rec-park',
      REC_EMAIL: 'operator@example.com',
      REC_PASSWORD: 'secret-password',
      REC_FIREBASE_API_KEY: 'firebase-web-key',
      REC_CDP_URL: 'http://127.0.0.1:9222',
      REC_PAYMENT_METHOD_ID: SAVED_PM_ID,
      REC_COMMIT_BOOKING: 'true',
      BROWSER_USE_API_KEY: 'bu_test_key',
      BROWSER_USE_PROFILE_ID: '11111111-2222-4333-8444-555555555555',
      BROWSER_USE_MAX_COST_USD: '2.5',
    });
    expect(full.port).toBe(4040);
    expect(full.rec.orgSlug).toBe('san-francisco-rec-park');
    expect(full.rec.cdpUrl).toBe('http://127.0.0.1:9222');
    expect(full.rec.paymentMethodId).toBe(SAVED_PM_ID);
    expect(full.rec.commitBooking).toBe(true);
    expect(full.browserUse?.apiKey).toBe('bu_test_key');
    expect(full.browserUse?.maxCostUsd).toBe(2.5);
  });

  it('fails closed in the template caller auth scaffold until implemented', async () => {
    await expect(authenticateRequest(new Request('https://courts.example/mcp'))).resolves.toBeNull();
    await expect(
      authenticateRequest(new Request('https://courts.example/mcp', {headers: {authorization: 'Bearer raw'}})),
    ).rejects.toThrow(/callerFromVerifiedToken is not implemented/);
    await expect(callerFromVerifiedToken('raw')).rejects.toThrow(/callerFromVerifiedToken is not implemented/);
  });

  it('serializes Rec.us query parameters and timestamps accurately', () => {
    expect(serializeBrackets({pg: {num: 1, size: 25}, timeStatuses: ['future']})).toBe(
      'pg%5Bnum%5D=1&pg%5Bsize%5D=25&timeStatuses%5B%5D=future',
    );
    expect(serializeJsonObjects({publishedSites: true, include: ['order'], filter: {a: 1}})).toBe(
      'publishedSites=true&include%5B%5D=order&filter=%7B%22a%22%3A1%7D',
    );
    expect(sqlLocalTimestamp('2026-12-15', '12:00')).toBe('2026-12-15 12:00:00');
    expect(sqlLocalTimestamp('2026-12-15', '24:00')).toBe('2026-12-16 00:00:00');
    expect(parseIsoDate('2026-02-29')).toBeNull();
    expect(formatCourtSlotLineItemId(COURT_1_ID, '2026-12-15', '12:00', 90)).toBe('court:8ad0975e:2026-12-15:1200:90m');
  });

  it('serves live Rec.us park search, availability, schedule fallback, and fixed-price buy_day_pass', async () => {
    const processor = await createMockLaneProcessor();
    const recMock = createMockRecAndBrowserUse();
    const app = createRecCourtServer({
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      resource: RESOURCE,
      fetchImpl: processor.fetchImpl,
      backendFetchImpl: recMock.fetchImpl,
      authenticateRequest: testTokenAuth,
      now: () => FIXED_NOW,
    });

    const health = await app.fetch(new Request('https://courts.template.example/health'));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      ok: true,
      service: 'rec-court-mcp',
      rec_org_slug: 'san-francisco-rec-park',
      rec_auth_configured: false,
      browser_use_configured: false,
    });

    const guest = await connectTestClient(app.fetch);
    const alice = await connectTestClient(app.fetch, 'token-alice');
    try {
      const search = parseJsonText(await guest.callTool({name: 'search_courts', arguments: {query: 'Dolores'}}));
      const venues = search.venues as Array<Record<string, unknown>>;
      expect(venues).toHaveLength(1);
      expect(venues[0]).toMatchObject({
        location_id: DOLORES_ID,
        venue_name: 'Dolores',
        city: 'San Francisco',
        reservable_courts_count: 2,
        walk_up_courts: ['Court 4'],
      });

      const avail = parseJsonText(
        await guest.callTool({name: 'check_availability', arguments: {location_id: DOLORES_ID, date: '2026-12-15'}}),
      );
      expect(avail.availability_verified).toBe(true);
      expect(avail.walk_up_courts).toEqual(['Court 4']);
      const slots = avail.slots as Array<Record<string, unknown>>;
      expect(slots).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            court_id: COURT_1_ID,
            court_sport_id: COURT_1_SPORT_ID,
            court_number: 'Court 1',
            sport: 'Tennis',
            start_time: '12:00',
            end_time: '13:30',
            duration_minutes: 90,
            price_cents: 750,
          }),
          expect.objectContaining({
            court_id: COURT_3_ID,
            court_sport_id: COURT_3_SPORT_ID,
            court_number: 'Court 3',
            sport: 'Pickleball',
            start_time: '09:00',
            end_time: '10:00',
            duration_minutes: 60,
            price_cents: 500,
          }),
        ]),
      );

      const firstPass = parseJsonText(
        await alice.callTool({
          name: 'buy_day_pass',
          arguments: {location_id: DOLORES_ID, date: '2026-12-15', player_name: 'Alice'},
        }),
      );
      expect(firstPass.status).toBe('payment_required');
      expect(firstPass.maximum_total_cents).toBe(1000);
      await processor.approveCheckout(String(firstPass.checkout_id), 'alice@example.com');

      const issued = parseJsonText(
        await alice.callTool({
          name: 'buy_day_pass',
          arguments: {location_id: DOLORES_ID, date: '2026-12-15', player_name: 'Alice'},
        }),
      );
      expect(issued).toMatchObject({
        status: 'issued',
        location_id: DOLORES_ID,
        venue_name: 'Dolores',
        buyer_email: 'alice@example.com',
        price_cents: 1000,
      });
    } finally {
      await guest.close();
      await alice.close();
    }

    const fallbackMock = createMockRecAndBrowserUse({useScheduleFallback: true});
    const fallbackApp = createRecCourtServer({
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      resource: RESOURCE,
      fetchImpl: processor.fetchImpl,
      backendFetchImpl: fallbackMock.fetchImpl,
      authenticateRequest: testTokenAuth,
      now: () => FIXED_NOW,
    });
    const guest2 = await connectTestClient(fallbackApp.fetch);
    try {
      const avail = parseJsonText(
        await guest2.callTool({name: 'check_availability', arguments: {location_id: DOLORES_ID, date: '2026-12-15'}}),
      );
      expect(avail.availability_verified).toBe(false);
      expect((avail.slots as Array<Record<string, unknown>>)[0]).toMatchObject({
        court_id: COURT_1_ID,
        start_time: '12:00',
        end_time: '13:30',
        price_cents: 750,
      });
    } finally {
      await guest2.close();
    }
  });

  it('completes a multi-tool booking session in sandbox mode, handles dispute webhook, and refunds on cancel', async () => {
    const processor = await createMockLaneProcessor();
    const recMock = createMockRecAndBrowserUse();
    const app = createRecCourtServer({
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      webhookSecret: WEBHOOK_SECRET,
      resource: RESOURCE,
      fetchImpl: processor.fetchImpl,
      backendFetchImpl: recMock.fetchImpl,
      authenticateRequest: testTokenAuth,
      now: () => FIXED_NOW,
    });

    const alice = await connectTestClient(app.fetch, 'token-alice');
    const bob = await connectTestClient(app.fetch, 'token-bob');
    const sessionId = 'rec-sandbox-1';
    try {
      const staged = parseJsonText(
        await alice.callTool({
          name: 'add_court_slot',
          arguments: {
            session_id: sessionId,
            location_id: DOLORES_ID,
            court_id: COURT_1_ID,
            date: '2026-12-15',
            start_time: '12:00',
            duration_minutes: 90,
          },
        }),
      );
      expect(staged).toMatchObject({
        venue_name: 'Dolores',
        court_number: 'Court 1',
        price_cents: 750,
        due_now_cents: 750,
      });

      const addon = parseJsonText(
        await alice.callTool({
          name: 'add_booking_addon',
          arguments: {session_id: sessionId, addon_id: 'racket-kit', quantity: 1},
        }),
      );
      expect(addon.due_now_cents).toBe(1950);

      const payReq = parseJsonText(
        await alice.callTool({
          name: 'checkout_booking',
          arguments: {session_id: sessionId, player_name: 'Alice'},
        }),
      );
      expect(payReq.status).toBe('payment_required');
      expect(payReq.maximum_total_cents).toBe(1950);

      const checkoutId = String(payReq.checkout_id);
      await processor.approveCheckout(checkoutId, 'alice@example.com');

      const confirmed = parseJsonText(
        await alice.callTool({
          name: 'checkout_booking',
          arguments: {session_id: sessionId, player_name: 'Alice'},
        }),
      );
      expect(confirmed).toMatchObject({
        status: 'confirmed',
        fulfillment_mode: 'sandbox_local',
        checkout_id: checkoutId,
        total_cents: 1950,
      });

      const bobCancel = await bob.callTool({
        name: 'cancel_reservation',
        arguments: {reservation_id: String(confirmed.reservation_id)},
      });
      expect(bobCancel.isError).toBe(true);

      const webhookBody = JSON.stringify({
        type: 'dispute.evidence_requested',
        timestamp: FIXED_NOW.toISOString(),
        data: {
          dispute_id: 'dsp_rec_1',
          checkout_id: checkoutId,
          order_id: String(confirmed.order_id),
          payment_id: `pay_${checkoutId}`,
          payment_mandate_id: `pm_${checkoutId}`,
          cart_hash: sha256Hex(`${checkoutId}:${sessionId}:${ALICE.sub}`),
          committed_proof_hash: computeProofHash({
            content: [{type: 'text', text: JSON.stringify(confirmed)}],
            structuredContent: confirmed as JsonValue,
          }),
          source: 'wallet_dispute',
          reason: 'item_not_as_described',
          amount_cents: 1950,
          currency: 'USD',
          respond_by: '2026-12-20T18:00:00.000Z',
          submit_evidence_url: 'https://api.getonlane.com/v1/disputes/dsp_rec_1/evidence',
        },
      });
      const webhookRes = await app.fetch(
        new Request('https://courts.template.example/webhooks/lane', {
          method: 'POST',
          headers: signWebhookHeaders(WEBHOOK_SECRET, webhookBody),
          body: webhookBody,
        }),
      );
      expect(webhookRes.status).toBe(200);
      expect(processor.disputeEvidence).toHaveLength(1);
      expect(processor.disputeEvidence[0]!.summary).toContain('Dolores Court 1');

      const cancelled = parseJsonText(
        await alice.callTool({
          name: 'cancel_reservation',
          arguments: {reservation_id: String(confirmed.reservation_id), reason: 'Rain'},
        }),
      );
      expect(cancelled).toMatchObject({
        status: 'cancelled',
        refunded_cents: 1950,
        reversal_status: 'reversed',
      });
    } finally {
      await alice.close();
      await bob.close();
    }
  });

  it('rehearses a live Rec.us hold + Browser Use v4 checkout and releases the hold without committing', async () => {
    const processor = await createMockLaneProcessor();
    const recMock = createMockRecAndBrowserUse({browserUseRehearsalSuccess: true});
    const browserUse = new BrowserUseClient({
      apiKey: 'bu_test_key',
      fetchImpl: recMock.fetchImpl,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    const backend = createRecCourtBackend({
      recEmail: 'operator@example.com',
      recPassword: 'operator-password',
      recFirebaseApiKey: 'test-firebase-key',
      recCommitBooking: false,
      browserUse,
      fetchImpl: recMock.fetchImpl,
      now: () => FIXED_NOW,
    });
    const app = createRecCourtServer({
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      resource: RESOURCE,
      fetchImpl: processor.fetchImpl,
      backend,
      authenticateRequest: testTokenAuth,
    });

    const alice = await connectTestClient(app.fetch, 'token-alice');
    const sessionId = 'rec-rehearsal-1';
    try {
      await alice.callTool({
        name: 'add_court_slot',
        arguments: {
          session_id: sessionId,
          location_id: DOLORES_ID,
          court_id: COURT_1_ID,
          date: '2026-12-15',
          start_time: '12:00',
          duration_minutes: 90,
        },
      });
      const payReq = parseJsonText(await alice.callTool({name: 'checkout_booking', arguments: {session_id: sessionId}}));
      await processor.approveCheckout(String(payReq.checkout_id), 'alice@example.com');

      const confirmed = parseJsonText(
        await alice.callTool({name: 'checkout_booking', arguments: {session_id: sessionId}}),
      );
      expect(confirmed).toMatchObject({
        status: 'confirmed',
        fulfillment_mode: 'browser_use_rehearsal',
        rec_order_id: 'ord_rec_1',
        rec_order_item_ids: ['oi_rec_1'],
        released_hold_items: ['oi_rec_1'],
        browser_use_run_id: 'run_bu_1',
      });
      expect(recMock.holds).toHaveLength(1);
      expect(recMock.holds[0]!.body).toMatchObject({
        siteActivityIds: [COURT_1_SPORT_ID],
        from: {date: '2026-12-15', time: '12:00:00'},
        to: {date: '2026-12-15', time: '13:30:00'},
        participantUserId: 'participant_1',
      });
      expect(recMock.releasedItems).toEqual(['oi_rec_1']);
      expect(recMock.browserUseRuns).toHaveLength(1);
      expect(recMock.browserUseRuns[0]!.request.browserSettings).toMatchObject({solveCaptchas: false});
      expect(recMock.browserUseRuns[0]!.request.secretBindings).toEqual([
        {alias: 'rec_email', source: {type: 'inline', value: 'operator@example.com'}, allowedDomains: ['rec.us']},
        {alias: 'rec_password', source: {type: 'inline', value: 'operator-password'}, allowedDomains: ['rec.us']},
      ]);
      expect(String(recMock.browserUseRuns[0]!.request.task)).toContain('REHEARSAL MODE');
    } finally {
      await alice.close();
    }
  });

  it('commits a real Rec.us booking via Browser Use v4, verifies bookings, and cancels upstream on cancel_reservation', async () => {
    const processor = await createMockLaneProcessor();
    const recMock = createMockRecAndBrowserUse({browserUseCommitSuccess: true, smsVerifiedFresh: false});
    const browserUse = new BrowserUseClient({
      apiKey: 'bu_test_key',
      profileId: '11111111-2222-4333-8444-555555555555',
      fetchImpl: recMock.fetchImpl,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    const backend = createRecCourtBackend({
      recEmail: 'operator@example.com',
      recPassword: 'operator-password',
      recFirebaseApiKey: 'test-firebase-key',
      recCommitBooking: true,
      browserUse,
      fetchImpl: recMock.fetchImpl,
      now: () => FIXED_NOW,
    });
    const app = createRecCourtServer({
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      resource: RESOURCE,
      fetchImpl: processor.fetchImpl,
      backend,
      authenticateRequest: testTokenAuth,
    });

    const alice = await connectTestClient(app.fetch, 'token-alice');
    const sessionId = 'rec-commit-1';
    try {
      const smsStatus = parseJsonText(await alice.callTool({name: 'verify_rec_sms', arguments: {action: 'status'}}));
      expect(smsStatus.verifiedRecently).toBe(false);
      await alice.callTool({name: 'verify_rec_sms', arguments: {action: 'send'}});
      const smsVerified = parseJsonText(
        await alice.callTool({name: 'verify_rec_sms', arguments: {action: 'verify', code: '654321'}}),
      );
      expect(smsVerified.verifiedRecently).toBe(true);
      expect(recMock.smsEvents).toEqual([{action: 'send'}, {action: 'verify', code: '654321'}]);

      await alice.callTool({
        name: 'add_court_slot',
        arguments: {
          session_id: sessionId,
          location_id: DOLORES_ID,
          court_id: COURT_1_ID,
          date: '2026-12-15',
          start_time: '12:00',
        },
      });
      const payReq = parseJsonText(await alice.callTool({name: 'checkout_booking', arguments: {session_id: sessionId}}));
      await processor.approveCheckout(String(payReq.checkout_id), 'alice@example.com');

      const confirmed = parseJsonText(
        await alice.callTool({name: 'checkout_booking', arguments: {session_id: sessionId}}),
      );
      expect(confirmed).toMatchObject({
        status: 'confirmed',
        fulfillment_mode: 'browser_use_commit',
        rec_order_id: 'ord_rec_1',
        rec_booking_id: 'bk_rec_1',
        browser_use_run_id: 'run_bu_1',
        released_hold_items: [],
      });
      expect(recMock.releasedItems).toEqual([]);

      const listed = parseJsonText(await alice.callTool({name: 'list_reservations', arguments: {status: 'confirmed'}}));
      expect((listed.upstream_rec_bookings as Array<Record<string, unknown>>)[0]).toMatchObject({
        booking_ref: 'bk_rec_1',
        venue_name: 'Dolores',
        court_number: 'Court 1',
      });

      const cancelled = parseJsonText(
        await alice.callTool({
          name: 'cancel_reservation',
          arguments: {reservation_id: String(confirmed.reservation_id), reason: 'Schedule conflict'},
        }),
      );
      expect(cancelled).toMatchObject({
        status: 'cancelled',
        refunded_cents: 750,
      });
      expect(recMock.cancelledBookings).toEqual(['bk_rec_1']);
      expect(processor.reversals).toHaveLength(1);
    } finally {
      await alice.close();
    }
  });

  it('auto-cancels Lane checkout without charging when live Rec.us price rises or slot is taken before commit', async () => {
    const processor = await createMockLaneProcessor();
    const recMock = createMockRecAndBrowserUse({slotTakenOnHold: true});
    const backend = createRecCourtBackend({
      recEmail: 'operator@example.com',
      recPassword: 'operator-password',
      recFirebaseApiKey: 'test-firebase-key',
      fetchImpl: recMock.fetchImpl,
      now: () => FIXED_NOW,
    });
    const app = createRecCourtServer({
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      resource: RESOURCE,
      fetchImpl: processor.fetchImpl,
      backend,
      authenticateRequest: testTokenAuth,
    });

    const alice = await connectTestClient(app.fetch, 'token-alice');
    try {
      await alice.callTool({
        name: 'add_court_slot',
        arguments: {
          session_id: 'race-1',
          location_id: DOLORES_ID,
          court_id: COURT_1_ID,
          date: '2026-12-15',
          start_time: '12:00',
        },
      });
      const payReq = parseJsonText(await alice.callTool({name: 'checkout_booking', arguments: {session_id: 'race-1'}}));
      await processor.approveCheckout(String(payReq.checkout_id), 'alice@example.com');

      const failed = await alice.callTool({name: 'checkout_booking', arguments: {session_id: 'race-1'}});
      expect(failed.isError).toBe(true);
      expect(parseJsonText(failed).error).toBe('slot_unavailable');
      expect(processor.cancels).toHaveLength(1);
      expect(processor.charges).toHaveLength(0);

      recMock.setCourt1PriceCents(950);
      await alice.callTool({
        name: 'add_court_slot',
        arguments: {
          session_id: 'price-rise-1',
          location_id: DOLORES_ID,
          court_id: COURT_1_ID,
          date: '2026-12-15',
          start_time: '16:30',
        },
      });
      const payReq2 = parseJsonText(
        await alice.callTool({name: 'checkout_booking', arguments: {session_id: 'price-rise-1'}}),
      );
      await processor.approveCheckout(String(payReq2.checkout_id), 'alice@example.com');
      recMock.setCourt1PriceCents(1200);

      const failed2 = await alice.callTool({name: 'checkout_booking', arguments: {session_id: 'price-rise-1'}});
      expect(failed2.isError).toBe(true);
      expect(parseJsonText(failed2).error).toBe('price_increased');
      expect(processor.cancels).toHaveLength(2);
      expect(processor.charges).toHaveLength(0);
    } finally {
      await alice.close();
    }
  });

  it('extracts a Rec.us Firebase session via local Chromium CDP and Browser Use hosted browsers', async () => {
    const recMock = createMockRecAndBrowserUse();
    const localCdp = createMockCdpSocketFactory({email: 'cdp-user@example.com'});
    const fromLocal = await extractRecSessionFromCdp('http://127.0.0.1:9222', {
      fetchImpl: recMock.fetchImpl,
      webSocketFactory: localCdp.factory,
    });
    expect(fromLocal.ok).toBe(true);
    if (fromLocal.ok) {
      expect(fromLocal.session.idToken).toBe('fb_id_token_1');
      expect(fromLocal.session.email).toBe('cdp-user@example.com');
      expect(fromLocal.session.firebaseApiKey).toBe('test-firebase-key');
    }
    expect(localCdp.cdpCalls.some((c) => c.url === 'ws://127.0.0.1:9222/devtools/page/page_rec_1')).toBe(true);

    const hostedCdp = createMockCdpSocketFactory({email: 'profile-user@example.com'});
    const browserUse = new BrowserUseClient({
      apiKey: 'bu_test_key',
      profileId: '11111111-2222-4333-8444-555555555555',
      fetchImpl: recMock.fetchImpl,
      webSocketFactory: hostedCdp.factory,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    const acquired = await browserUse.acquireRecSession({signInIfNeeded: false});
    expect(acquired.ok).toBe(true);
    if (acquired.ok) {
      expect(acquired.session.email).toBe('profile-user@example.com');
    }
    expect(recMock.hostedBrowsers).toHaveLength(1);
    expect(recMock.hostedBrowsers[0]!.request).toMatchObject({
      profileId: '11111111-2222-4333-8444-555555555555',
      solveCaptchas: false,
      proxyCountryCode: 'us',
    });
    expect(recMock.hostedBrowsers[0]!.stopped).toBe(true);
    expect(hostedCdp.cdpCalls.map((c) => c.method)).toEqual(
      expect.arrayContaining(['Target.getTargets', 'Target.attachToTarget', 'Runtime.evaluate']),
    );

    const setup = await browserUse.openInteractiveSetupSession();
    expect(setup).toMatchObject({
      browserId: 'br_bu_2',
      liveUrl: 'https://live.browser-use.example/browser/br_bu_2',
      targetUrl: 'https://www.rec.us/app/profile/payment-methods',
    });
    expect(await browserUse.stopBrowser(setup.browserId)).toBe(true);
    expect(recMock.hostedBrowsers[1]!.stopped).toBe(true);
  });

  it('reports rec_account_status from a Chromium CDP session and commits directly with a saved card on file', async () => {
    const processor = await createMockLaneProcessor();
    const recMock = createMockRecAndBrowserUse({hasSavedCardOnFile: true, smsVerifiedFresh: true});
    const cdpStub = createMockCdpSocketFactory({email: 'operator@example.com'});
    const backend = createRecCourtBackend({
      recCdpUrl: 'http://127.0.0.1:9222',
      recCommitBooking: true,
      fetchImpl: recMock.fetchImpl,
      webSocketFactory: cdpStub.factory,
      now: () => FIXED_NOW,
    });
    const app = createRecCourtServer({
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      resource: RESOURCE,
      fetchImpl: processor.fetchImpl,
      backend,
      authenticateRequest: testTokenAuth,
    });

    const alice = await connectTestClient(app.fetch, 'token-alice');
    const sessionId = 'rec-saved-card-1';
    try {
      const account = parseJsonText(await alice.callTool({name: 'rec_account_status', arguments: {}}));
      expect(account).toMatchObject({
        authenticated: true,
        session_source: 'cdp_browser',
        rec_user_id: REC_USER_ID,
        email: 'operator@example.com',
        has_card_on_file: true,
        sms_verified_recently: true,
        commit_mode: true,
        sign_in_url: 'https://www.rec.us/locations',
        add_card_url: 'https://www.rec.us/app/profile/payment-methods',
        saved_payment_methods: [
          {
            id: SAVED_PM_ID,
            type: 'card',
            brand: 'visa',
            last4: '4242',
            exp_month: 12,
            exp_year: 2029,
            is_default: true,
          },
        ],
      });

      await alice.callTool({
        name: 'add_court_slot',
        arguments: {
          session_id: sessionId,
          location_id: DOLORES_ID,
          court_id: COURT_1_ID,
          date: '2026-12-15',
          start_time: '12:00',
        },
      });
      const payReq = parseJsonText(await alice.callTool({name: 'checkout_booking', arguments: {session_id: sessionId}}));
      await processor.approveCheckout(String(payReq.checkout_id), 'alice@example.com');

      const confirmed = parseJsonText(
        await alice.callTool({name: 'checkout_booking', arguments: {session_id: sessionId}}),
      );
      expect(confirmed).toMatchObject({
        status: 'confirmed',
        fulfillment_mode: 'rec_api_saved_card',
        rec_order_id: 'ord_rec_1',
        rec_booking_id: 'bk_rec_api_1',
        browser_use_run_id: null,
        released_hold_items: [],
      });
      expect(recMock.paidOrders).toHaveLength(1);
      expect(recMock.paidOrders[0]).toEqual({
        orderId: 'ord_rec_1',
        body: {
          data: {
            payments: [{paymentMethodType: 'card-online', amountCents: 750, paymentMethodId: SAVED_PM_ID}],
            onSession: true,
            selectedOrderItemIds: ['oi_rec_1'],
            distributions: {oi_rec_1: 750},
          },
        },
      });
      expect(recMock.browserUseRuns).toHaveLength(0);

      const cancelled = parseJsonText(
        await alice.callTool({
          name: 'cancel_reservation',
          arguments: {reservation_id: String(confirmed.reservation_id), reason: 'Weather'},
        }),
      );
      expect(cancelled).toMatchObject({
        status: 'cancelled',
        refunded_cents: 750,
      });
      expect(recMock.cancelledBookings).toEqual(['bk_rec_api_1']);
      expect(processor.reversals).toHaveLength(1);
    } finally {
      await alice.close();
    }
  });

  it('bootstraps a browser-free Rec.us session from REC_REFRESH_TOKEN and REC_FIREBASE_API_KEY', async () => {
    const recMock = createMockRecAndBrowserUse({hasSavedCardOnFile: true, smsVerifiedFresh: true});
    const backend = createRecCourtBackend({
      recRefreshToken: 'fb_refresh_1',
      recFirebaseApiKey: 'test-firebase-key',
      recCommitBooking: true,
      fetchImpl: recMock.fetchImpl,
      now: () => FIXED_NOW,
    });
    expect(backend.recAuthConfigured).toBe(true);
    const status = await backend.getAccountStatus();
    expect(status).toMatchObject({
      authenticated: true,
      sessionSource: 'refresh_token',
      recUserId: REC_USER_ID,
      email: 'operator@example.com',
      hasCardOnFile: true,
      smsVerifiedRecently: true,
    });
  });

  it('exposes SEP-1865 MCP Apps UI resources and binds tools with structuredContent and _meta.ui', async () => {
    const recMock = createMockRecAndBrowserUse({hasSavedCardOnFile: true, smsVerifiedFresh: true});
    const processor = await createMockLaneProcessor();
    const app = createRecCourtServer({
      resource: RESOURCE,
      clientId: 'mcpc_rec_ui',
      clientSecret: 'mcps_test_rec_ui',
      fetchImpl: processor.fetchImpl,
      backendFetchImpl: recMock.fetchImpl,
      rec: {email: 'operator@example.com', password: 'secret', commitBooking: false},
      authenticateRequest: testTokenAuth,
      now: () => FIXED_NOW,
    });
    const alice = await connectTestClient(app.fetch, 'token-alice');
    try {
      const {resources} = await alice.listResources();
      const uris = resources.map((r) => r.uri);
      expect(uris).toEqual(expect.arrayContaining(Object.values(REC_COURT_UI_RESOURCES).map((u) => u.uri)));
      for (const ui of Object.values(REC_COURT_UI_RESOURCES)) {
        const listed = resources.find((r) => r.uri === ui.uri);
        expect(listed?.mimeType).toBe(MCP_APP_MIME_TYPE);
        const read = await alice.readResource({uri: ui.uri});
        const first = read.contents[0];
        expect(first?.mimeType).toBe(MCP_APP_MIME_TYPE);
        const html = first && 'text' in first ? first.text : '';
        expect(html).toContain('ui/initialize');
        expect(html).toContain('ui/notifications/tool-result');
        expect(html).toContain('ui/open-link');
        expect(html).toContain("Content-Security-Policy");
      }

      const {tools} = await alice.listTools();
      const searchTool = tools.find((t) => t.name === 'search_courts');
      const availTool = tools.find((t) => t.name === 'check_availability');
      const passTool = tools.find((t) => t.name === 'buy_day_pass');
      const acctTool = tools.find((t) => t.name === 'rec_account_status');
      expect(searchTool?._meta).toMatchObject({ui: {resourceUri: REC_COURT_UI_RESOURCES.parks.uri}});
      expect(availTool?._meta).toMatchObject({ui: {resourceUri: REC_COURT_UI_RESOURCES.availability.uri}});
      expect(passTool?._meta).toMatchObject({ui: {resourceUri: REC_COURT_UI_RESOURCES.booking.uri}});
      expect(acctTool?._meta).toMatchObject({ui: {resourceUri: REC_COURT_UI_RESOURCES.account.uri}});

      const searchRes = await alice.callTool({name: 'search_courts', arguments: {query: 'Dolores'}});
      expect(searchRes.isError).toBeFalsy();
      expect(searchRes.structuredContent).toMatchObject({organization_slug: 'san-francisco-rec-park'});
      expect(searchRes._meta).toMatchObject({
        ui: {resourceUri: REC_COURT_UI_RESOURCES.parks.uri},
        'ui/resourceUri': REC_COURT_UI_RESOURCES.parks.uri,
      });

      const passRes = await alice.callTool({
        name: 'buy_day_pass',
        arguments: {location_id: DOLORES_ID, date: '2026-12-15'},
      });
      expect(passRes.isError).toBeFalsy();
      expect(passRes.structuredContent).toMatchObject({status: 'payment_required'});
      expect(passRes._meta).toMatchObject({ui: {resourceUri: REC_COURT_UI_RESOURCES.booking.uri}});

      const badRes = await alice.callTool({
        name: 'check_availability',
        arguments: {location_id: DOLORES_ID, date: 'not-a-date'},
      });
      expect(badRes.isError).toBe(true);
      expect(badRes._meta).toBeUndefined();
    } finally {
      await alice.close();
    }
  });

  it('contains zero prose comments in template TypeScript sources', () => {
    for (const rel of [
      'app.ts',
      'browser-use.ts',
      'caller.ts',
      'config.ts',
      'courts.ts',
      'rec-api.ts',
      'server.ts',
      'server.test.ts',
      'ui.ts',
    ]) {
      const content = readFileSync(new URL(`./${rel}`, import.meta.url), 'utf8');
      expect(content).not.toMatch(/^\s*\/\//m);
    }
  });
});
