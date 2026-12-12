import {McpServer, createMcpHandler} from '@modelcontextprotocol/server';
import {
  createLanePayments,
  defineProduct,
  FixedPrice,
  type CallerIdentity,
  type RequestHeaders,
} from '@getonlane/mcp-payments';
import {z} from 'zod';

type ExtraWithAuth = {
  authInfo?: {extra?: Record<string, unknown>};
  http?: {authInfo?: {extra?: Record<string, unknown>}};
};

const FLIGHT = defineProduct({id: 'flight', title: 'Round-trip flight'});
const HOTEL = defineProduct({id: 'hotel', title: 'Hotel stay (per night)'});

function callerFromExtra(extra: unknown): CallerIdentity | null {
  const e = extra as ExtraWithAuth | undefined;
  const info = e?.authInfo ?? e?.http?.authInfo;
  return (info?.extra?.merchantCaller as CallerIdentity | undefined) ?? null;
}

export function createMultiToolCartServer(opts: {
  resource: URL;
  apiKey?: string;
  headers?: RequestHeaders;
  authenticateRequest: (req: Request) => CallerIdentity | null | Promise<CallerIdentity | null>;
  fetchImpl?: typeof fetch;
}) {
  const lane = createLanePayments({
    apiKey: opts.apiKey,
    headers: opts.headers,
    resource: opts.resource,
    ...(opts.fetchImpl ? {fetchImpl: opts.fetchImpl} : {}),
    resolveCaller: callerFromExtra,
  });

  const quickQuote = lane.paidTool<{symbol: string}>(
    {
      name: 'quick_quote',
      description: 'Single-call fixed-price market quote ($1.00).',
      price: new FixedPrice({amount_cents: 100}),
    },
    async (args) => ({
      content: [{type: 'text', text: `${args.symbol}: $142.50`}],
    }),
  );

  const addFlight = lane.tool<{cart_id?: string; route: string; price_cents: number}>(
    {
      name: 'add_flight',
      description: 'Stage a flight onto a shared trip cart without charging.',
    },
    async (args, ctx) => {
      const cart = await ctx.emitProduct({
        item: FLIGHT,
        price: new FixedPrice({amount_cents: args.price_cents}),
        reason: args.route,
      });
      return {
        content: [{type: 'text', text: JSON.stringify({due_now_cents: cart.dueNowCents, items: cart.lineItems.length})}],
      };
    },
  );

  const addHotel = lane.tool<{cart_id?: string; hotel: string; nights: number; nightly_cents: number}>(
    {
      name: 'add_hotel',
      description: 'Stage a hotel stay onto a shared trip cart without charging.',
    },
    async (args, ctx) => {
      const cart = await ctx.emitProduct({
        item: HOTEL,
        quantity: args.nights,
        price: new FixedPrice({amount_cents: args.nights * args.nightly_cents}),
        reason: args.hotel,
      });
      return {
        content: [{type: 'text', text: JSON.stringify({due_now_cents: cart.dueNowCents, items: cart.lineItems.length})}],
      };
    },
  );

  const viewCart = lane.tool<{cart_id?: string}>(
    {
      name: 'view_cart',
      description: 'Inspect the shared cart items and current lifecycle status.',
    },
    async (_args, ctx) => {
      const state = await ctx.cartStatus();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              cart_id: state.cartId,
              status: state.status,
              due_now_cents: state.cart.dueNowCents,
              checkout_id: state.checkout?.checkoutId ?? null,
            }),
          },
        ],
      };
    },
  );

  const checkoutTrip = lane.paidTool<{cart_id?: string}>(
    {
      name: 'checkout_trip',
      description: 'Authorize and capture all staged items in the shared trip cart.',
      autoClose: true,
    },
    async (_args, paid) => ({
      content: [{type: 'text', text: `Booked trip (checkout ${paid.checkout.checkoutId}).`}],
    }),
  );

  const startResearch = lane.paidTool<{session_id: string; budget_cents: number}>(
    {
      name: 'start_research',
      description: 'Authorize a spending envelope for downstream metered research tools.',
      cart: (args) => `research:${args.session_id}`,
      budgetCents: (args) => args.budget_cents,
    },
    async (args, paid) => ({
      content: [{type: 'text', text: JSON.stringify({session_id: args.session_id, checkout_id: paid.checkout.checkoutId})}],
    }),
  );

  const runQuery = lane.tool<{session_id: string; query_id: string; topic: string}>(
    {
      name: 'run_query',
      description: 'Run one metered research query ($1.50) against an authorized research session.',
      cart: (args) => `research:${args.session_id}`,
    },
    async (args, ctx) => {
      const charge = await ctx.charge(150, {idempotencyKey: `${args.session_id}:${args.query_id}`});
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              topic: args.topic,
              billed_cents: charge.receipt.amount_cents,
              remaining_cents: charge.authorization?.remainingCents ?? null,
            }),
          },
        ],
      };
    },
  );

  const finishResearch = lane.tool<{checkout_id: string}>(
    {
      name: 'finish_research',
      description: 'Close an authorized research session checkout.',
    },
    async (args, ctx) => {
      const closed = await ctx.closeCheckout({checkoutId: args.checkout_id, orderId: `ord_${args.checkout_id}`});
      return closed.ok ? closed.result : closed.response;
    },
  );

  const build = () => {
    const server = new McpServer({name: 'lane-multi-tool-cart-example', version: '0.1.0'});
    server.registerTool('quick_quote', {inputSchema: {symbol: z.string().min(1)}}, quickQuote);
    server.registerTool(
      'add_flight',
      {inputSchema: {cart_id: z.string().min(1).optional(), route: z.string().min(1), price_cents: z.number().int().positive()}},
      addFlight,
    );
    server.registerTool(
      'add_hotel',
      {inputSchema: {cart_id: z.string().min(1).optional(), hotel: z.string().min(1), nights: z.number().int().positive(), nightly_cents: z.number().int().positive()}},
      addHotel,
    );
    server.registerTool('view_cart', {inputSchema: {cart_id: z.string().min(1).optional()}}, viewCart);
    server.registerTool('checkout_trip', {inputSchema: {cart_id: z.string().min(1).optional()}}, checkoutTrip);
    server.registerTool(
      'start_research',
      {inputSchema: {session_id: z.string().min(1), budget_cents: z.number().int().positive()}},
      startResearch,
    );
    server.registerTool(
      'run_query',
      {inputSchema: {session_id: z.string().min(1), query_id: z.string().min(1), topic: z.string().min(1)}},
      runQuery,
    );
    server.registerTool('finish_research', {inputSchema: {checkout_id: z.string().min(1)}}, finishResearch);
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
