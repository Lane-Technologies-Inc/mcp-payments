import {McpServer, createMcpHandler} from '@modelcontextprotocol/server';
import {createLanePayments, defineLineItem, PaymentNotAdmitted, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {type RequestHeaders} from '@getonlane/mcp-payments/providers';
import {z} from 'zod';

type ExtraWithAuth = {
  authInfo?: {extra?: Record<string, unknown>};
  http?: {authInfo?: {extra?: Record<string, unknown>}};
};

const FLIGHT = defineLineItem({id: 'flight', title: 'Round-trip flight'});
const HOTEL = defineLineItem({id: 'hotel', title: 'Hotel stay (per night)'});

const json = (value: unknown): McpToolResult => ({content: [{type: 'text', text: JSON.stringify(value)}]});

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

  const addFlight = async (args: {quote_id: string; route: string; price_cents: number}, extra: unknown) => {
    const quote = await lane.fromContext(extra).quote(args.quote_id).add({item: FLIGHT, price: args.price_cents, reason: args.route});
    return json({due_now_cents: quote.dueNowCents, items: quote.lineItems.length});
  };

  const addHotel = async (args: {quote_id: string; hotel: string; nights: number; nightly_cents: number}, extra: unknown) => {
    const quote = await lane.fromContext(extra).quote(args.quote_id).add({
      item: HOTEL,
      quantity: args.nights,
      price: args.nights * args.nightly_cents,
      reason: args.hotel,
    });
    return json({due_now_cents: quote.dueNowCents, items: quote.lineItems.length});
  };

  const viewQuote = async (args: {quote_id: string}, extra: unknown) => {
    const state = await lane.fromContext(extra).quote(args.quote_id).status();
    return json({
      quote_id: state.quoteId,
      status: state.status,
      due_now_cents: state.quote.dueNowCents,
      checkout_id: state.checkout?.checkoutId ?? null,
    });
  };

  const checkoutTrip = async (args: {quote_id: string}, extra: unknown) => {
    try {
      const quote = lane.fromContext(extra).quote(args.quote_id);
      await quote.freeze({tool: 'checkout_trip', args});
      const paid = await quote.checkout();
      for (const line of paid.snapshot.cart.line_items) {
        if (line.price.type === 'fixed') await paid.emitCharge({lineItemId: line.id, idempotencyKey: `${paid.checkoutId}:${line.id}`});
      }
      return await paid.withReceipt({content: [{type: 'text', text: `Booked trip (checkout ${paid.checkoutId}).`}]});
    } catch (err) {
      if (err instanceof PaymentNotAdmitted) return err.result;
      throw err;
    }
  };

  const QUOTE_ID = z.string().min(1).describe('Your id for this trip. Pass the same id to every tool of the trip and to the retry after approval.');

  const build = () => {
    const server = new McpServer({name: 'lane-quote-example', version: '0.1.0'});
    server.registerTool('quick_quote', {inputSchema: {symbol: z.string().min(1)}}, quickQuote);
    server.registerTool(
      'add_flight',
      {inputSchema: {quote_id: QUOTE_ID, route: z.string().min(1), price_cents: z.number().int().positive()}},
      addFlight,
    );
    server.registerTool(
      'add_hotel',
      {inputSchema: {quote_id: QUOTE_ID, hotel: z.string().min(1), nights: z.number().int().positive(), nightly_cents: z.number().int().positive()}},
      addHotel,
    );
    server.registerTool('view_quote', {inputSchema: {quote_id: QUOTE_ID}}, viewQuote);
    server.registerTool('checkout_trip', {inputSchema: {quote_id: QUOTE_ID}}, checkoutTrip);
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
