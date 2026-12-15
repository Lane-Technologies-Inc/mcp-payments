/**
 * @file Recreation court booking MCP server built on `mcp-use` 2.x, `@getonlane/mcp-payments`, the live Rec.us
 * (`https://api.rec.us`) booking API, and optional Browser Use Cloud v4 checkout execution.
 */

import {randomUUID} from 'node:crypto';
import {MCPServer} from 'mcp-use';
import {
  createLanePayments,
  exportPublicJwks,
  price,
  type CallerIdentity,
  type JsonValue,
  type LaneKeyPair,
  type LanePayments,
  type McpToolResult,
  type RequestHeaders,
  type ToolReturn,
} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {BrowserUseClient} from './browser-use.js';
import {authenticateRequest} from './caller.js';
import type {BrowserUseConfig, RecApiConfig} from './config.js';
import {
  DAY_PASS,
  DAY_PASS_PRICE_CENTS,
  createRecCourtBackend,
  parseAddonLineItemId,
  parseStagedCourtSlot,
  type AddonId,
  type BookedAddon,
  type RecCourtBackend,
  type Reservation,
  type StagedCourtSlot,
} from './courts.js';
import {RecError, parseIsoDate} from './rec-api.js';
import {MCP_APP_MIME_TYPE, REC_COURT_UI_RESOURCES, toolUiMeta, type RecCourtUiResource} from './ui.js';

/** Options accepted by `createRecCourtServer`. */
export type RecCourtServerOptions = {
  readonly resource: URL;
  readonly apiKey?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly headers?: RequestHeaders;
  readonly signingKeys?: LaneKeyPair;
  readonly webhookSecret?: string;
  readonly rec?: Partial<RecApiConfig>;
  readonly browserUse?: BrowserUseConfig;
  readonly backend?: RecCourtBackend;
  readonly authenticateRequest?: (req: Request) => CallerIdentity | null | Promise<CallerIdentity | null>;
  readonly resolveCaller?: (ctx: unknown) => CallerIdentity | null | Promise<CallerIdentity | null>;
  readonly fetchImpl?: typeof fetch;
  readonly backendFetchImpl?: typeof fetch;
  readonly now?: () => Date;
};

/** Running handle returned by `createRecCourtServer`. */
export type RecCourtServer = {
  readonly server: MCPServer;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly payments: LanePayments;
  readonly backend: RecCourtBackend;
  listen(port?: number, options?: {readonly host?: string}): Promise<void>;
  close(): Promise<void>;
};

const ADDON_SCHEMA = z.enum(['court-lights', 'paddle-kit', 'racket-kit', 'ball-machine', 'guest-pass']);
const DATE_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD format');
const CLOCK_TIME_SCHEMA = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM format (for example "09:00" or "16:30")');
const DURATION_SCHEMA = z.union([z.literal(30), z.literal(60), z.literal(90), z.literal(120)]);
const SESSION_ID_SCHEMA = z
  .string()
  .min(1)
  .describe(
    'Your billing session id for this booking. Send the same session_id across add/view/checkout calls and on the paid retry after approval; start a new session_id for a different booking.',
  );

const SEARCH_COURTS_SCHEMA = z.object({
  query: z.string().min(1).optional().describe('Optional text filter matching park name, street address, city, or sport.'),
  city: z.string().min(1).optional().describe('Optional city filter (for example "San Francisco").'),
  sport: z.string().min(1).optional().describe('Optional sport filter (for example "tennis", "pickleball", or "basketball").'),
  limit: z.number().int().min(1).max(200).optional().describe('Maximum parks to return (default 50, max 200).'),
  offset: z.number().int().min(0).optional().describe('Pagination offset for additional parks.'),
});

const CHECK_AVAILABILITY_SCHEMA = z.object({
  location_id: z.string().min(1).describe('Park location_id returned by search_courts (for example Dolores Park UUID).'),
  date: DATE_SCHEMA.describe('Calendar date to inspect (YYYY-MM-DD).'),
  court_id: z.string().min(1).optional().describe('Optional specific court_id to filter slots.'),
  sport: z.string().min(1).optional().describe('Optional sport filter (for example "tennis" or "pickleball").'),
  start_after: CLOCK_TIME_SCHEMA.optional().describe('Only show slots starting at or after this local time (HH:MM).'),
  end_before: CLOCK_TIME_SCHEMA.optional().describe('Only show slots ending at or before this local time (HH:MM).'),
});

const BUY_DAY_PASS_SCHEMA = z.object({
  location_id: z.string().min(1).describe('Park location_id from search_courts for open-play drop-in access.'),
  date: DATE_SCHEMA.describe('Calendar date for the day pass (YYYY-MM-DD).'),
  player_name: z.string().min(1).max(120).optional().describe('Optional player display name for check-in.'),
});

const ADD_COURT_SCHEMA = z.object({
  session_id: SESSION_ID_SCHEMA,
  location_id: z.string().min(1).describe('Park location_id from search_courts.'),
  court_id: z.string().min(1).describe('Court UUID from check_availability.'),
  date: DATE_SCHEMA.describe('Reservation date (YYYY-MM-DD).'),
  start_time: CLOCK_TIME_SCHEMA.describe('Slot start time in 24-hour local HH:MM format (for example "09:00" or "12:00").'),
  duration_minutes: DURATION_SCHEMA.optional().describe(
    'Slot length in minutes (30, 60, 90, or 120). Omit to use the court slot duration from check_availability.',
  ),
  court_sport_id: z.string().min(1).optional().describe('Optional Rec.us court_sport_id from check_availability.'),
  sport: z.string().min(1).optional().describe('Optional sport name when a court supports multiple sports.'),
});

const ADD_ADDON_SCHEMA = z.object({
  session_id: SESSION_ID_SCHEMA,
  addon_id: ADDON_SCHEMA.describe('Add-on id from search_courts (for example "court-lights" or "paddle-kit").'),
  quantity: z.number().int().min(1).max(10).default(1).describe('Number of add-on units to add (1-10).'),
});

const REMOVE_ITEM_SCHEMA = z.object({
  session_id: SESSION_ID_SCHEMA,
  line_item_id: z.string().min(1).describe('Line item id from view_booking_session (for example "court:..." or "addon:paddle-kit").'),
  quantity: z.number().int().min(1).optional().describe('Optional quantity to remove; omit to remove the entire line item.'),
});

const VIEW_SESSION_SCHEMA = z.object({
  session_id: SESSION_ID_SCHEMA,
});

const CHECKOUT_BOOKING_SCHEMA = z.object({
  session_id: SESSION_ID_SCHEMA,
  player_name: z.string().min(1).max(120).optional().describe('Optional player display name for court check-in.'),
  notes: z.string().max(280).optional().describe('Optional booking note (for example singles/doubles).'),
});

const LIST_RESERVATIONS_SCHEMA = z.object({
  status: z.enum(['confirmed', 'cancelled', 'all']).default('confirmed').describe('Reservation status filter.'),
});

const CANCEL_RESERVATION_SCHEMA = z.object({
  reservation_id: z.string().min(1).describe('Reservation id returned by checkout_booking or list_reservations.'),
  reason: z.string().max(280).optional().describe('Optional cancellation reason recorded on the refund.'),
});

const VERIFY_REC_SMS_SCHEMA = z.object({
  action: z.enum(['status', 'send', 'verify']).describe('Check SMS freshness ("status"), request an SMS code ("send"), or submit one ("verify").'),
  code: z.string().min(1).max(16).optional().describe('SMS verification code required when action="verify".'),
});

const REC_ACCOUNT_STATUS_SCHEMA = z.object({});

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonResult(data: unknown, uiId?: RecCourtUiResource['id']): McpToolResult {
  return {
    content: [{type: 'text', text: JSON.stringify(data, null, 2)}],
    ...(isRecordObject(data) ? {structuredContent: data} : {}),
    ...(uiId ? {_meta: toolUiMeta(uiId)} : {}),
  };
}

function attachUiMeta(result: McpToolResult, uiId: RecCourtUiResource['id']): McpToolResult {
  if (result.isError) return result;
  let structured = result.structuredContent;
  if (!structured && Array.isArray(result.content)) {
    const firstText = result.content.find(
      (block): block is {type: 'text'; text: string} => block.type === 'text' && typeof block.text === 'string',
    );
    if (firstText) {
      try {
        const parsed: unknown = JSON.parse(firstText.text);
        if (isRecordObject(parsed)) structured = parsed;
      } catch (parseErr) {
        if (!(parseErr instanceof SyntaxError)) throw parseErr;
        structured = undefined;
      }
    }
  }
  const rawMeta = (result as McpToolResult & {_meta?: unknown})._meta;
  const existingMeta = isRecordObject(rawMeta) ? rawMeta : {};
  return {
    ...result,
    ...(structured ? {structuredContent: structured} : {}),
    _meta: {...existingMeta, ...toolUiMeta(uiId)},
  } as McpToolResult;
}

function withToolUi<Args, Ctx>(
  uiId: RecCourtUiResource['id'],
  handler: (args: Args, ctx: Ctx) => Promise<McpToolResult>,
): (args: Args, ctx: Ctx) => Promise<McpToolResult> {
  return async (args, ctx) => attachUiMeta(await handler(args, ctx), uiId);
}

function toolError(error: string, message: string): McpToolResult {
  return {
    isError: true,
    content: [{type: 'text', text: JSON.stringify({error, message}, null, 2)}],
  };
}

function schemaJson(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema) as Record<string, unknown>;
}

function errorCodeOf(err: unknown): string | null {
  if (!err || typeof err !== 'object' || !('code' in err)) return null;
  const code = (err as {code?: unknown}).code;
  return typeof code === 'string' && code.trim().length > 0 ? code : null;
}

async function runToolAction(fn: () => Promise<ToolReturn>): Promise<ToolReturn> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof RecError) {
      return toolError(err.typeCode || err.name, err.message);
    }
    const code = errorCodeOf(err);
    if (code) {
      const message = err instanceof Error ? err.message : String(err);
      return toolError(code, message);
    }
    throw err;
  }
}

function serializeReservation(r: Reservation) {
  return {
    reservation_id: r.reservationId,
    confirmation_code: r.confirmationCode,
    status: r.status,
    fulfillment_mode: r.fulfillmentMode,
    session_id: r.sessionId,
    checkout_id: r.checkoutId,
    order_id: r.orderId,
    rec_order_id: r.recOrderId,
    rec_order_item_ids: r.recOrderItemIds,
    rec_booking_id: r.recBookingId,
    rec_checkout_url: r.recCheckoutUrl,
    browser_use_run_id: r.browserUseRunId,
    released_hold_items: r.releasedHoldItems,
    player_name: r.playerName,
    buyer_email: r.buyerEmail,
    notes: r.notes,
    total_cents: r.totalCents,
    currency: r.currency,
    confirmed_at: r.confirmedAt,
    cancelled_at: r.cancelledAt,
    cancel_reason: r.cancelReason,
    reversal_id: r.reversalId,
    slots: r.slots.map((s) => ({
      line_item_id: s.lineItemId,
      location_id: s.locationId,
      venue_name: s.venueName,
      court_id: s.courtId,
      court_sport_id: s.courtSportId,
      court_number: s.courtNumber,
      sport: s.sport,
      date: s.date,
      start_time: s.startTime,
      end_time: s.endTime,
      duration_minutes: s.durationMinutes,
      price_cents: s.priceCents,
    })),
    add_ons: r.addOns.map((a) => ({
      addon_id: a.addonId,
      line_item_id: a.lineItemId,
      title: a.title,
      quantity: a.quantity,
      price_cents: a.priceCents,
    })),
  };
}

/**
 * Builds the `mcp-use` recreation court MCP server wired to `@getonlane/mcp-payments`, the live Rec.us JSON API,
 * and optional Browser Use v4 checkout automation.
 */
export function createRecCourtServer(opts: RecCourtServerOptions): RecCourtServer {
  const backendFetch = opts.backendFetchImpl ?? fetch;
  const browserUseClient =
    opts.browserUse &&
    new BrowserUseClient({
      apiKey: opts.browserUse.apiKey,
      apiBase: opts.browserUse.apiBase,
      profileId: opts.browserUse.profileId,
      model: opts.browserUse.model,
      maxCostUsd: opts.browserUse.maxCostUsd,
      fetchImpl: backendFetch,
    });

  const backend =
    opts.backend ??
    createRecCourtBackend({
      recApiBase: opts.rec?.apiBase,
      recOrgSlug: opts.rec?.orgSlug,
      recRegionId: opts.rec?.regionId,
      recEmail: opts.rec?.email,
      recPassword: opts.rec?.password,
      recFirebaseApiKey: opts.rec?.firebaseApiKey,
      recIdToken: opts.rec?.idToken,
      recRefreshToken: opts.rec?.refreshToken,
      recLocalId: opts.rec?.localId,
      recCdpUrl: opts.rec?.cdpUrl,
      recPaymentMethodId: opts.rec?.paymentMethodId,
      recCommitBooking: opts.rec?.commitBooking,
      recHoldOnly: opts.rec?.holdOnly,
      ...(browserUseClient ? {browserUse: browserUseClient} : {}),
      fetchImpl: backendFetch,
      ...(opts.now ? {now: opts.now} : {}),
    });

  const resolveCallerFromCtx = async (ctx: unknown): Promise<CallerIdentity | null> => {
    if (opts.resolveCaller) return opts.resolveCaller(ctx);
    const req =
      (ctx as {request?: {raw?: Request}; req?: {raw?: Request}} | undefined)?.request?.raw ??
      (ctx as {req?: {raw?: Request}} | undefined)?.req?.raw;
    if (!req) return null;
    return opts.authenticateRequest ? opts.authenticateRequest(req) : authenticateRequest(req);
  };

  const basicAuthHeader =
    opts.clientId && opts.clientSecret
      ? `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')}`
      : undefined;

  const mergedHeaders: RequestHeaders | undefined = basicAuthHeader
    ? typeof opts.headers === 'function'
      ? async (ctx) => ({
          authorization: basicAuthHeader,
          ...(await (opts.headers as Exclude<RequestHeaders, Readonly<Record<string, string | undefined>>>)(ctx)),
        })
      : {authorization: basicAuthHeader, ...(opts.headers ?? {})}
    : opts.headers;

  const lane = createLanePayments({
    ...(!basicAuthHeader && opts.apiKey ? {apiKey: opts.apiKey} : {}),
    ...(mergedHeaders ? {headers: mergedHeaders} : {}),
    resource: opts.resource,
    ...(opts.signingKeys ? {signingKeys: opts.signingKeys} : {}),
    ...(opts.fetchImpl ? {fetchImpl: opts.fetchImpl} : {}),
    resolveCaller: resolveCallerFromCtx,
    ...(opts.webhookSecret ? {webhooks: {secret: opts.webhookSecret}} : {}),
  });

  if (opts.webhookSecret) {
    lane.webhooks.on('dispute.evidence_requested', async (event) => {
      const reservation = backend.getReservationByCheckout(event.checkout_id);
      if (!reservation || !reservation.evidence) return undefined;
      return {
        evidence: reservation.evidence,
        summary: `Confirmed court reservation ${reservation.confirmationCode} (${reservation.reservationId}, mode=${reservation.fulfillmentMode}) for ${reservation.slots.map((s) => `${s.venueName} ${s.courtNumber} on ${s.date} ${s.startTime}-${s.endTime}`).join(', ')}.`,
      };
    });
  }

  const server = new MCPServer({
    name: 'rec-court-mcp',
    version: '0.2.0',
    instructions:
      'Live public recreation court booking MCP server backed by api.rec.us, Chromium CDP / Browser Use v4 session and checkout automation, and @getonlane/mcp-payments. Browse parks with search_courts, inspect live reservable slots and real prices with check_availability, check Rec.us session and card-on-file readiness with rec_account_status, stage court slots and optional add-ons onto a stable session_id with add_court_slot and add_booking_addon, confirm and pay via checkout_booking, verify SMS OTP when required via verify_rec_sms, and manage bookings with list_reservations and cancel_reservation.',
  });

  server.get('/health', (c) =>
    c.json({
      ok: true,
      service: 'rec-court-mcp',
      resource: opts.resource.href,
      rec_api_base: backend.recApiBase,
      rec_org_slug: backend.recOrgSlug,
      rec_auth_configured: backend.recAuthConfigured,
      browser_use_configured: backend.browserUseConfigured,
      commit_mode: backend.commitMode,
      ui_resources: Object.values(REC_COURT_UI_RESOURCES).map((ui) => ui.uri),
    }),
  );

  for (const ui of Object.values(REC_COURT_UI_RESOURCES)) {
    const resourceUiMeta = {
      ui: {
        prefersBorder: true,
        csp: {resourceDomains: [...ui.csp.resourceDomains]},
      },
    };
    server.resource(
      {
        name: ui.name,
        uri: ui.uri,
        title: ui.title,
        description: ui.description,
        mimeType: MCP_APP_MIME_TYPE,
        _meta: resourceUiMeta,
      },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: MCP_APP_MIME_TYPE,
            text: ui.html,
            _meta: resourceUiMeta,
          },
        ],
      }),
    );
  }

  if (opts.signingKeys) {
    const jwksPath = new URL(lane.capability().signing_jwks_uri!).pathname;
    const keys = opts.signingKeys;
    server.get(jwksPath, async (c) => c.json(await exportPublicJwks(keys)));
  }

  if (opts.webhookSecret) {
    server.post('/webhooks/lane', async (c) => {
      const {status} = await lane.webhooks.handle({
        rawBody: await c.req.text(),
        headers: c.req.raw.headers,
      });
      return new Response(null, {status});
    });
  }

  const TOOL_UI_BY_NAME: Readonly<Record<string, RecCourtUiResource['id']>> = {
    search_courts: 'parks',
    check_availability: 'availability',
    buy_day_pass: 'booking',
    add_court_slot: 'booking',
    add_booking_addon: 'booking',
    remove_booking_item: 'booking',
    view_booking_session: 'booking',
    checkout_booking: 'booking',
    list_reservations: 'booking',
    cancel_reservation: 'booking',
    rec_account_status: 'account',
  };

  server.use('mcp:tools/list', async (_ctx, next) => {
    const tools = await next();
    return tools.map((tool) => {
      const uiId = TOOL_UI_BY_NAME[tool.name];
      if (!uiId) return tool;
      return {
        ...tool,
        _meta: {
          ...(isRecordObject(tool._meta) ? tool._meta : {}),
          ...toolUiMeta(uiId),
        },
      };
    });
  });

  const searchCourtsDef = {
    name: 'search_courts',
    description: 'Search live public recreation parks and courts from api.rec.us, plus optional add-ons and drop-in day pass pricing.',
    inputSchema: SEARCH_COURTS_SCHEMA,
    annotations: {readOnlyHint: true},
  } as const;

  const checkAvailabilityDef = {
    name: 'check_availability',
    description: 'Check live bookable court slots, durations, walk-up courts, and real price quotes from api.rec.us for one park and date (YYYY-MM-DD).',
    inputSchema: CHECK_AVAILABILITY_SCHEMA,
    annotations: {readOnlyHint: true},
  } as const;

  const buyDayPassDef = {
    name: 'buy_day_pass',
    description: 'Buy a single-call fixed-price ($10.00) same-day open-play drop-in pass for a verified park location_id.',
    inputSchema: BUY_DAY_PASS_SCHEMA,
  } as const;

  const addCourtDef = {
    name: 'add_court_slot',
    description: 'Validate a live Rec.us court slot, quote its real price from api.rec.us, and stage it onto a booking billing session without charging.',
    inputSchema: ADD_COURT_SCHEMA,
  } as const;

  const addAddonDef = {
    name: 'add_booking_addon',
    description: 'Stage optional court lighting, equipment rentals, or guest passes onto a booking billing session without charging.',
    inputSchema: ADD_ADDON_SCHEMA,
  } as const;

  const removeItemDef = {
    name: 'remove_booking_item',
    description: 'Remove a court slot or add-on line item from an open booking billing session.',
    inputSchema: REMOVE_ITEM_SCHEMA,
  } as const;

  const viewSessionDef = {
    name: 'view_booking_session',
    description: 'Inspect staged court slots, add-ons, totals, and checkout status for a booking billing session.',
    inputSchema: VIEW_SESSION_SCHEMA,
    annotations: {readOnlyHint: true},
  } as const;

  const checkoutBookingDef = {
    name: 'checkout_booking',
    description: 'Collect payment via Lane for staged court slots and add-ons, then fulfill the reservation against api.rec.us (and Browser Use when configured).',
    inputSchema: CHECKOUT_BOOKING_SCHEMA,
  } as const;

  const listReservationsDef = {
    name: 'list_reservations',
    description: 'List confirmed or cancelled court reservations owned by the authenticated caller, plus upcoming Rec.us account bookings when configured.',
    inputSchema: LIST_RESERVATIONS_SCHEMA,
    annotations: {readOnlyHint: true},
  } as const;

  const cancelReservationDef = {
    name: 'cancel_reservation',
    description: 'Cancel a confirmed court reservation (including upstream Rec.us booking cancellation or hold release) and issue a full Lane refund.',
    inputSchema: CANCEL_RESERVATION_SCHEMA,
  } as const;

  const verifyRecSmsDef = {
    name: 'verify_rec_sms',
    description: 'Check Rec.us mobile SMS verification freshness, request an SMS code, or verify a received code before holding a court.',
    inputSchema: VERIFY_REC_SMS_SCHEMA,
  } as const;

  const recAccountStatusDef = {
    name: 'rec_account_status',
    description:
      'Inspect live Rec.us session readiness (password, Chromium CDP, or Browser Use profile), saved cards on file (masked), SMS freshness, and the URL to add a card directly in Rec.us.',
    inputSchema: REC_ACCOUNT_STATUS_SCHEMA,
    annotations: {readOnlyHint: true},
  } as const;

  const selectSession = (args: {session_id: string}) => args.session_id;

  const buyDayPassHandler = lane.paidTool<z.output<typeof BUY_DAY_PASS_SCHEMA>>(
    {
      name: buyDayPassDef.name,
      description: buyDayPassDef.description,
      inputSchema: schemaJson(BUY_DAY_PASS_SCHEMA),
      item: DAY_PASS,
      price: DAY_PASS_PRICE_CENTS,
      requiredBuyerFields: ['email'],
    },
    async (args, paid) => {
      if (!parseIsoDate(args.date)) {
        return toolError('invalid_date', `"${args.date}" is not a valid calendar date.`);
      }
      const venue = await backend.getVenueSummary(args.location_id);
      if (!venue) {
        return toolError('location_not_found', `Unknown Rec.us location_id "${args.location_id}". Call search_courts first.`);
      }
      return {
        status: 'issued',
        pass_code: `PASS-${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`,
        location_id: venue.locationId,
        venue_name: venue.venueName,
        address: venue.address,
        date: args.date,
        player_name: args.player_name ?? null,
        buyer_email: paid.buyer?.email ?? null,
        checkout_id: paid.checkoutId,
        price_cents: DAY_PASS_PRICE_CENTS,
        currency: 'USD',
      };
    },
  );

  const addCourtHandler = lane.tool<z.output<typeof ADD_COURT_SCHEMA>>(
    {
      name: addCourtDef.name,
      description: addCourtDef.description,
      inputSchema: schemaJson(ADD_COURT_SCHEMA),
      billingSession: selectSession,
    },
    async (args, ctx) =>
      runToolAction(async () => {
        const quoted = await backend.quoteSlot({
          locationId: args.location_id,
          courtId: args.court_id,
          courtSportId: args.court_sport_id,
          sport: args.sport,
          date: args.date,
          startTime: args.start_time,
          durationMinutes: args.duration_minutes,
        });
        if (!quoted.ok) {
          return toolError(quoted.error, quoted.message);
        }
        const snapshot = await ctx.emitLineItem({
          item: quoted.lineItem,
          price: price.fixed(quoted.slot.priceCents),
          idempotencyKey: `stage:${quoted.slot.lineItemId}`,
          reason: `Stage ${quoted.slot.venueName} ${quoted.slot.courtNumber} on ${quoted.slot.date} ${quoted.slot.startTime}-${quoted.slot.endTime}`,
        });
        return {
          session_id: ctx.sessionId,
          staged_line_item_id: quoted.slot.lineItemId,
          location_id: quoted.slot.locationId,
          venue_name: quoted.slot.venueName,
          court_id: quoted.slot.courtId,
          court_sport_id: quoted.slot.courtSportId,
          court_number: quoted.slot.courtNumber,
          sport: quoted.slot.sport,
          date: quoted.slot.date,
          start_time: quoted.slot.startTime,
          end_time: quoted.slot.endTime,
          duration_minutes: quoted.slot.durationMinutes,
          price_cents: quoted.slot.priceCents,
          due_now_cents: snapshot.dueNowCents,
          line_item_count: snapshot.lineItems.length,
        };
      }),
  );

  const addAddonHandler = lane.tool<z.output<typeof ADD_ADDON_SCHEMA>>(
    {
      name: addAddonDef.name,
      description: addAddonDef.description,
      inputSchema: schemaJson(ADD_ADDON_SCHEMA),
      billingSession: selectSession,
    },
    async (args, ctx) => {
      const addon = backend.getAddon(args.addon_id);
      if (!addon) {
        return toolError('addon_not_found', `Unknown addon_id "${args.addon_id}".`);
      }
      const lineTotalCents = addon.unitPriceCents * args.quantity;
      return runToolAction(async () => {
        const snapshot = await ctx.emitLineItem({
          item: addon.lineItem,
          quantity: args.quantity,
          price: price.fixed(lineTotalCents),
          reason: `Add ${args.quantity}x ${addon.title}`,
        });
        return {
          session_id: ctx.sessionId,
          staged_line_item_id: addon.lineItemId,
          quantity: args.quantity,
          price_cents: lineTotalCents,
          due_now_cents: snapshot.dueNowCents,
          line_item_count: snapshot.lineItems.length,
        };
      });
    },
  );

  const removeItemHandler = lane.tool<z.output<typeof REMOVE_ITEM_SCHEMA>>(
    {
      name: removeItemDef.name,
      description: removeItemDef.description,
      inputSchema: schemaJson(REMOVE_ITEM_SCHEMA),
      billingSession: selectSession,
    },
    async (args, ctx) =>
      runToolAction(async () => {
        const snapshot = await ctx.billingSession().remove({
          lineItemId: args.line_item_id,
          ...(args.quantity !== undefined ? {quantity: args.quantity} : {}),
          reason: `Remove ${args.line_item_id}`,
        });
        return {
          session_id: ctx.sessionId,
          removed_line_item_id: args.line_item_id,
          due_now_cents: snapshot.dueNowCents,
          line_items: snapshot.lineItems.map((line) => ({
            id: line.id,
            title: line.title,
            quantity: line.quantity,
            due_now_cents: line.price.dueNowCents,
          })),
        };
      }),
  );

  const viewSessionHandler = lane.tool<z.output<typeof VIEW_SESSION_SCHEMA>>(
    {
      name: viewSessionDef.name,
      description: viewSessionDef.description,
      inputSchema: schemaJson(VIEW_SESSION_SCHEMA),
      billingSession: selectSession,
    },
    async (_args, ctx) =>
      runToolAction(async () => {
        const state = await ctx.sessionStatus();
        return {
          session_id: state.sessionId,
          status: state.status,
          currency: 'USD',
          due_now_cents: state.session.dueNowCents,
          predicted_budget_cents: state.session.predictedBudgetCents,
          checkout_id: state.checkout?.checkoutId ?? null,
          line_items: state.session.lineItems.map((line) => ({
            id: line.id,
            title: line.title,
            quantity: line.quantity,
            due_now_cents: line.price.dueNowCents,
          })),
        };
      }),
  );

  const checkoutBookingHandler = lane.tool<z.output<typeof CHECKOUT_BOOKING_SCHEMA>>(
    {
      name: checkoutBookingDef.name,
      description: checkoutBookingDef.description,
      inputSchema: schemaJson(CHECKOUT_BOOKING_SCHEMA),
      billingSession: selectSession,
    },
    async (args, ctx) => {
      const paid = await ctx.startBillingSession({
        autoClose: true,
        requiredBuyerFields: ['email'],
      });
      const slots: StagedCourtSlot[] = [];
      const addOns: BookedAddon[] = [];
      let totalCents = 0;

      for (const line of paid.checkout.cart.line_items) {
        totalCents += line.price.dueNowCents;
        const parsedSlot = parseStagedCourtSlot(line);
        if (parsedSlot) {
          slots.push(parsedSlot);
          continue;
        }
        const addonId: AddonId | null = parseAddonLineItemId(line.id);
        if (addonId) {
          const addon = backend.getAddon(addonId);
          if (!addon) {
            return toolError('addon_not_found', `Add-on "${addonId}" in billing session no longer exists.`);
          }
          addOns.push({
            addonId,
            lineItemId: line.id,
            title: addon.title,
            quantity: line.quantity,
            priceCents: line.price.dueNowCents,
          });
        }
      }

      if (slots.length === 0) {
        return toolError(
          'empty_court_booking',
          'Billing session must contain at least one court time slot before checkout. Call add_court_slot first.',
        );
      }

      const fulfilled = await backend.fulfillPaidBooking({
        ownerSub: paid.caller.sub,
        sessionId: paid.sessionId,
        checkoutId: paid.checkoutId,
        orderId: `ord_${paid.checkoutId}`,
        playerName: args.player_name ?? null,
        buyerEmail: paid.buyer?.email ?? null,
        notes: args.notes ?? null,
        slots,
        addOns,
        totalCents,
      });

      if (!fulfilled.ok) {
        return toolError(fulfilled.error, fulfilled.message);
      }

      const payload = serializeReservation(fulfilled.reservation);
      const serialized = JSON.stringify(payload);
      backend.recordEvidence(paid.checkoutId, {
        content: [{type: 'text', text: serialized}],
        structuredContent: JSON.parse(serialized) as JsonValue,
      });
      return payload;
    },
  );

  const cancelReservationPayment = lane.tool<z.output<typeof CANCEL_RESERVATION_SCHEMA>>(
    {name: cancelReservationDef.name, description: cancelReservationDef.description, inputSchema: schemaJson(CANCEL_RESERVATION_SCHEMA)},
    async (args, ctx) => {
      const reservation = backend.getReservation(args.reservation_id);
      if (!reservation) {
        return toolError('reservation_not_found', `No reservation found with id "${args.reservation_id}".`);
      }
      const upstreamCancelled = await backend.cancelUpstreamBooking(reservation);
      if (!upstreamCancelled.ok) {
        return toolError('rec_cancel_failed', upstreamCancelled.message);
      }
      const reason = args.reason?.trim() || 'Customer cancelled court reservation';
      const reversed = await ctx.reverse({
        checkoutId: reservation.checkoutId,
        idempotencyKey: `cancel:${reservation.reservationId}`,
        reason,
      });
      if (!reversed.ok) return reversed.response;

      const updated = backend.markReservationCancelled(reservation.reservationId, {
        reversalId: reversed.reversalId,
        reason,
      });
      if (!updated) {
        return toolError('reservation_not_found', `No reservation found with id "${args.reservation_id}".`);
      }
      return {
        ...serializeReservation(updated),
        refunded_cents: reversed.reversedAmountCents,
        reversal_status: reversed.status,
      };
    },
  );

  server.tool(searchCourtsDef, async (args) => {
    try {
      const result = await backend.searchVenues({
        ...(args.query ? {query: args.query} : {}),
        ...(args.city ? {city: args.city} : {}),
        ...(args.sport ? {sport: args.sport} : {}),
        ...(args.limit !== undefined ? {limit: args.limit} : {}),
        ...(args.offset !== undefined ? {offset: args.offset} : {}),
      });
      return jsonResult({
        organization_slug: backend.recOrgSlug,
        venues: result.venues.map((v) => ({
          location_id: v.locationId,
          venue_name: v.venueName,
          city: v.city,
          address: v.address,
          hours_of_operation: v.hoursOfOperation,
          timezone: v.timezone,
          image_url: v.imageUrl,
          reservable_courts_count: v.reservableCourtsCount,
          walk_up_courts: v.walkUpCourts,
          sports: v.sports,
          published_dates: v.publishedDates,
        })),
        total_count: result.totalCount,
        truncated: result.truncated,
        add_ons: backend.addOns.map((a) => ({
          addon_id: a.id,
          title: a.title,
          description: a.description,
          unit_price_cents: a.unitPriceCents,
        })),
        day_pass: {
          line_item_id: DAY_PASS.id,
          title: DAY_PASS.title,
          price_cents: DAY_PASS_PRICE_CENTS,
        },
      }, 'parks');
    } catch (err) {
      if (err instanceof RecError) return toolError(err.typeCode || err.name, err.message);
      throw err;
    }
  });

  server.tool(checkAvailabilityDef, async (args) => {
    if (!parseIsoDate(args.date)) {
      return toolError('invalid_date', `"${args.date}" is not a valid calendar date.`);
    }
    try {
      const avail = await backend.checkAvailability({
        locationId: args.location_id,
        date: args.date,
        ...(args.court_id ? {courtId: args.court_id} : {}),
        ...(args.sport ? {sport: args.sport} : {}),
        ...(args.start_after ? {startAfter: args.start_after} : {}),
        ...(args.end_before ? {endBefore: args.end_before} : {}),
      });
      if (!avail) {
        return toolError('location_not_found', `Unknown Rec.us location_id "${args.location_id}". Call search_courts first.`);
      }
      return jsonResult({
        location_id: avail.locationId,
        venue_name: avail.venueName,
        address: avail.address,
        city: avail.city,
        timezone: avail.timezone,
        hours_of_operation: avail.hoursOfOperation,
        image_url: avail.imageUrl,
        date: avail.date,
        availability_verified: avail.availabilityVerified,
        sport_filter_applied: avail.sportFilterApplied,
        walk_up_courts: avail.walkUpCourts,
        published_dates: avail.publishedDates,
        slots: avail.slots.map((s) => ({
          location_id: s.locationId,
          venue_name: s.venueName,
          court_id: s.courtId,
          court_sport_id: s.courtSportId,
          court_number: s.courtNumber,
          sport: s.sportName,
          date: s.date,
          start_time: s.startTime,
          end_time: s.endTime,
          duration_minutes: s.durationMinutes,
          price_cents: s.priceCents,
          currency: s.currency,
        })),
      }, 'availability');
    } catch (err) {
      if (err instanceof RecError) return toolError(err.typeCode || err.name, err.message);
      throw err;
    }
  });

  server.tool(buyDayPassDef, withToolUi('booking', buyDayPassHandler));
  server.tool(addCourtDef, withToolUi('booking', addCourtHandler));
  server.tool(addAddonDef, withToolUi('booking', addAddonHandler));
  server.tool(removeItemDef, withToolUi('booking', removeItemHandler));
  server.tool(viewSessionDef, withToolUi('booking', viewSessionHandler));
  server.tool(checkoutBookingDef, withToolUi('booking', checkoutBookingHandler));

  server.tool(listReservationsDef, async (args, mcpCtx) => {
    const caller = await resolveCallerFromCtx(mcpCtx);
    if (!caller) {
      return toolError('ap2_caller_unauthenticated', 'Authentication required to list reservations.');
    }
    const reservations = backend.listReservations(caller.sub, args.status);
    const upstreamBookings = await backend.listUpstreamBookings();
    return jsonResult({
      reservations: reservations.map(serializeReservation),
      ...(upstreamBookings.length > 0
        ? {
            upstream_rec_bookings: upstreamBookings.map((b) => ({
              booking_ref: b.bookingRef,
              venue_name: b.venueName,
              court_number: b.courtNumber,
              date: b.date,
              start_time: b.startTime,
              end_time: b.endTime,
              status: b.status,
            })),
          }
        : {}),
    }, 'booking');
  });

  server.tool(cancelReservationDef, async (args, mcpCtx) => {
    const caller = await resolveCallerFromCtx(mcpCtx);
    if (!caller) {
      return toolError('ap2_caller_unauthenticated', 'Authentication required to cancel a reservation.');
    }
    const reservation = backend.getReservation(args.reservation_id);
    if (!reservation || reservation.ownerSub !== caller.sub) {
      return toolError('reservation_not_found', `No reservation found with id "${args.reservation_id}".`);
    }
    return attachUiMeta(await cancelReservationPayment(args, mcpCtx), 'booking');
  });

  server.tool(verifyRecSmsDef, async (args, mcpCtx) => {
    const caller = await resolveCallerFromCtx(mcpCtx);
    if (!caller) {
      return toolError('ap2_caller_unauthenticated', 'Authentication required to manage Rec.us SMS verification.');
    }
    try {
      const outcome = await backend.manageSmsVerification(args.action, args.code);
      if (!outcome.ok) return toolError('rec_sms_verification_failed', outcome.message);
      return jsonResult(outcome);
    } catch (err) {
      if (err instanceof RecError) return toolError(err.typeCode || err.name, err.message);
      throw err;
    }
  });

  server.tool(recAccountStatusDef, async (_args, mcpCtx) => {
    const caller = await resolveCallerFromCtx(mcpCtx);
    if (!caller) {
      return toolError('ap2_caller_unauthenticated', 'Authentication required to inspect Rec.us account readiness.');
    }
    try {
      const status = await backend.getAccountStatus();
      return jsonResult({
        authenticated: status.authenticated,
        session_source: status.sessionSource,
        rec_user_id: status.recUserId,
        email: status.email,
        has_card_on_file: status.hasCardOnFile,
        saved_payment_methods: status.savedPaymentMethods.map((pm) => ({
          id: pm.id,
          type: pm.type,
          brand: pm.brand,
          last4: pm.last4,
          exp_month: pm.expMonth,
          exp_year: pm.expYear,
          is_default: pm.isDefault,
        })),
        sms_verified_recently: status.smsVerifiedRecently,
        commit_mode: status.commitMode,
        sign_in_url: status.signInUrl,
        add_card_url: status.addCardUrl,
        message: status.message,
      }, 'account');
    } catch (err) {
      if (err instanceof RecError) return toolError(err.typeCode || err.name, err.message);
      throw err;
    }
  });

  return {
    server,
    fetch: (request: Request) => server.fetch(request),
    payments: lane,
    backend,
    async listen(port, options) {
      await server.listen(port, options);
    },
    async close() {
      await server.close();
    },
  };
}
