import {McpServer, createMcpHandler} from '@modelcontextprotocol/server';
import {
  createLanePayments,
  defineLineItem,
  price,
  type CallerIdentity,
  type RequestHeaders,
} from '@getonlane/mcp-payments';
import {z} from 'zod';

type ExtraWithAuth = {
  authInfo?: {extra?: Record<string, unknown>};
  http?: {authInfo?: {extra?: Record<string, unknown>}};
};

const FLIGHT = defineLineItem({id: 'flight', title: 'Round-trip flight'});
const HOTEL = defineLineItem({id: 'hotel', title: 'Hotel stay (per night)'});

function callerFromExtra(extra: unknown): CallerIdentity | null {
  const e = extra as ExtraWithAuth | undefined;
  const info = e?.authInfo ?? e?.http?.authInfo;
  return (info?.extra?.merchantCaller as CallerIdentity | undefined) ?? null;
}

export function createMultiToolCartServer(opts: {
  resource: URL;
  clientId?: string;
  clientSecret?: string;
  headers?: RequestHeaders;
  authenticateRequest: (req: Request) => CallerIdentity | null | Promise<CallerIdentity | null>;
  fetchImpl?: typeof fetch;
}) {
  const lane = createLanePayments({
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    headers: opts.headers,
    resource: opts.resource,
    ...(opts.fetchImpl ? {fetchImpl: opts.fetchImpl} : {}),
    resolveCaller: callerFromExtra,
  });

  const quickQuote = lane.paidTool<{symbol: string}>(
    {
      name: 'quick_quote',
      description: 'Single-call fixed-price market quote ($1.00).',
      price: 100,
    },
    (args) => `${args.symbol}: $142.50`,
  );

  const addFlight = lane.tool<{session_id?: string; route: string; price_cents: number}>(
    {
      name: 'add_flight',
      description: 'Stage a flight line item onto the billing session without charging.',
    },
    async (args, ctx) => {
      const session = await ctx.emitLineItem({
        item: FLIGHT,
        price: price.fixed(args.price_cents),
        reason: args.route,
      });
      return {due_now_cents: session.dueNowCents, items: session.lineItems.length};
    },
  );

  const addHotel = lane.tool<{session_id?: string; hotel: string; nights: number; nightly_cents: number}>(
    {
      name: 'add_hotel',
      description: 'Stage a hotel line item onto the billing session without charging.',
    },
    async (args, ctx) => {
      const session = await ctx.emitLineItem({
        item: HOTEL,
        quantity: args.nights,
        price: price.fixed(args.nights * args.nightly_cents),
        reason: args.hotel,
      });
      return {due_now_cents: session.dueNowCents, items: session.lineItems.length};
    },
  );

  const viewSession = lane.tool<{session_id?: string}>(
    {
      name: 'view_billing_session',
      description: 'Inspect the staged line items and current billing session status.',
    },
    async (_args, ctx) => {
      const state = await ctx.sessionStatus();
      return {
        session_id: state.sessionId,
        status: state.status,
        due_now_cents: state.session.dueNowCents,
        checkout_id: state.checkout?.checkoutId ?? null,
      };
    },
  );

  const checkoutTrip = lane.tool<{session_id?: string}>(
    {
      name: 'checkout_trip',
      description: 'Authorize and capture all staged line items in the billing session.',
    },
    async (_args, ctx) => {
      const paid = await ctx.startBillingSession({autoClose: true});
      return `Booked trip (checkout ${paid.checkoutId}).`;
    },
  );

  const build = () => {
    const server = new McpServer({name: 'lane-billing-session-example', version: '0.1.0'});
    server.registerTool('quick_quote', {inputSchema: {symbol: z.string().min(1)}}, quickQuote);
    server.registerTool(
      'add_flight',
      {inputSchema: {session_id: z.string().min(1).optional(), route: z.string().min(1), price_cents: z.number().int().positive()}},
      addFlight,
    );
    server.registerTool(
      'add_hotel',
      {inputSchema: {session_id: z.string().min(1).optional(), hotel: z.string().min(1), nights: z.number().int().positive(), nightly_cents: z.number().int().positive()}},
      addHotel,
    );
    server.registerTool('view_billing_session', {inputSchema: {session_id: z.string().min(1).optional()}}, viewSession);
    server.registerTool('checkout_trip', {inputSchema: {session_id: z.string().min(1).optional()}}, checkoutTrip);
    return server;
  };

  const mcp = createMcpHandler(() => build());
  const fetch = async (req: Request): Promise<Response> => {
    const caller = await opts.authenticateRequest(req);
    if (!caller) return Response.json({error: 'unauthorized'}, {status: 401});
    return mcp.fetch(req, {
      authInfo: {
        token: req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '',
        clientId: caller.clientResource ?? caller.sub,
        scopes: [],
        extra: {merchantCaller: caller},
      },
    });
  };

  return {fetch, payments: lane};
}
