import {create} from '@bufbuild/protobuf';
import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BillingService,
  CartSchema,
  CartService,
  CheckoutService,
  CloseStatus,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {describe, expect, it} from 'vitest';
import {
  createLanePayments,
  FixedPrice,
  PaymentNotAdmitted,
  type CallerIdentity,
  type McpToolResult,
} from '../index.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';

const RESOURCE = new URL('https://tools.unit.example/mcp');
const ALICE: CallerIdentity = {sub: 'usr_tool_unit', clientId: 'agent-client'};
type Extra = {caller: CallerIdentity | null};
const extra: Extra = {caller: ALICE};
const parsed = (r: McpToolResult) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

describe('lane.tool', () => {
  it('emits products onto a shared cart with tool attribution and never opens a checkout', async () => {
    const added: Array<{cartId: string; tool?: string; title?: string; amountCents?: bigint}> = [];
    let openCalls = 0;
    const mock = laneMock((on) => {
      on.service(CartService, {
        addCartLine: async (req) => {
          const inline = req.itemRef.case === 'item' ? req.itemRef.value : undefined;
          added.push({
            cartId: req.cartId,
            tool: req.tool,
            title: inline?.title,
            amountCents: req.price?.type.case === 'fixed' ? req.price.type.value.amountCents : undefined,
          });
          return {
            outcome: {
              case: 'cart',
              value: create(CartSchema, {
                cartId: req.cartId,
                currency: 'USD',
                lineItems: [
                  {
                    lineItem: {
                      id: inline?.id ?? 'item_1',
                      version: 1,
                      title: inline?.title ?? 'Flight',
                      quantity: 1,
                      price: req.price,
                    },
                    requiredBuyerFields: [],
                  },
                ],
              }),
            },
          };
        },
      });
      on.service(CheckoutService, {
        openCheckout: async () => {
          openCalls++;
          return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unexpected'}}};
        },
      });
    });

    const lane = createLanePayments<Extra>({
      auth: {type: 'bearer_api_key', apiKey: 'sk_test_tool'},
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const addFlight = lane.tool<{cart_id: string; code: string}>(
      {name: 'add_flight', cart: (args) => args.cart_id},
      async (args, ctx) => {
        const cart = await ctx.emitProduct({
          id: `flight:${args.code}`,
          title: `Flight ${args.code}`,
          price: new FixedPrice({amount_cents: 32000}),
        });
        return {content: [{type: 'text', text: JSON.stringify({due: cart.dueNowCents, count: cart.lineItems.length})}]};
      },
    );

    const out = await addFlight({cart_id: 'trip_1', code: 'UA100'}, extra);
    expect(parsed(out)).toEqual({due: 32000, count: 1});
    expect(added).toEqual([{cartId: 'trip_1', tool: 'add_flight', title: 'Flight UA100', amountCents: 32000n}]);
    expect(openCalls).toBe(0);
  });

  it('routes cartId charges through EmitCharges so an unapproved cart is refused instead of opened', async () => {
    let emitChargeCalls = 0;
    let emitChargesCalls = 0;
    const mock = laneMock((on) => {
      on.service(BillingService, {
        emitCharge: async () => {
          emitChargeCalls++;
          return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'must not call emitCharge for cartId'}}};
        },
        emitCharges: async (req) => {
          emitChargesCalls++;
          expect(req.charges).toHaveLength(1);
          expect(req.charges[0]!.cartId).toBe('trip_unpaid');
          expect(req.charges[0]!.idempotencyKey).toBe('step:1');
          return {
            outcome: {
              case: 'results',
              value: {
                results: [
                  {
                    outcome: {
                      case: 'refusal',
                      value: {code: RefusalCode.AP2_MANDATE_MISSING, message: 'checkout has no approval yet'},
                    },
                  },
                ],
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<Extra>({
      auth: {type: 'bearer_api_key', apiKey: 'sk_test_tool'},
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const metered = lane.tool<{cart_id: string}>(
      {name: 'run_step', cart: (args) => args.cart_id},
      async (_args, ctx) => {
        await ctx.charge(150, {idempotencyKey: 'step:1', lineItemId: 'usage'});
        return {content: [{type: 'text', text: 'never reached'}]};
      },
    );

    const out = await metered({cart_id: 'trip_unpaid'}, extra);
    expect(out.isError).toBe(true);
    expect(parsed(out)).toMatchObject({error: 'ap2_mandate_missing'});
    expect(emitChargeCalls).toBe(0);
    expect(emitChargesCalls).toBe(1);
  });

  it('allows handlers to catch PaymentNotAdmitted, rejects invalid charge targets, and closes checkouts', async () => {
    let closedId = '';
    const mock = laneMock((on) => {
      on.service(BillingService, {
        emitCharge: async (req) => ({
          outcome: {
            case: 'refusal',
            value: {code: RefusalCode.AP2_CHECKOUT_CLOSED, message: `closed ${req.checkoutId}`},
          },
        }),
      });
      on.service(CheckoutService, {
        closeCheckout: async (req) => {
          closedId = req.checkoutId;
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.CLOSED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: 'sha256:' + 'a'.repeat(64),
                paymentMandateId: 'mnd_1',
                confirmedAt: {seconds: 1700000000n, nanos: 0},
                checkout: {
                  checkoutId: req.checkoutId,
                  cartId: 'trip_1',
                  resource: RESOURCE.href,
                  currency: 'USD',
                  maximumTotalCents: 100n,
                  state: 4,
                  createdAt: {seconds: 1700000000n, nanos: 0},
                  updatedAt: {seconds: 1700000000n, nanos: 0},
                },
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<Extra>({
      auth: {type: 'bearer_api_key', apiKey: 'sk_test_tool'},
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const checkErrors = lane.tool<{mode: string}>(
      {name: 'check_errors'},
      async (args, ctx) => {
        if (args.mode === 'blank_key') {
          await ctx.charge(100, {checkoutId: 'chk_1', idempotencyKey: ' '});
        }
        if (args.mode === 'both_targets') {
          await ctx.charge(100, {checkoutId: 'chk_1', cartId: 'cart_1', idempotencyKey: 'k1'});
        }
        if (args.mode === 'no_cart') {
          await ctx.emitProduct({id: 'x', title: 'X', price: new FixedPrice({amount_cents: 100})});
        }
        if (args.mode === 'catch_not_admitted') {
          try {
            await ctx.charge(100, {checkoutId: 'chk_closed', idempotencyKey: 'k2'});
          } catch (err) {
            if (!(err instanceof PaymentNotAdmitted)) throw err;
            return {content: [{type: 'text', text: `caught:${err.status}`}]};
          }
        }
        const closed = await ctx.closeCheckout({checkoutId: 'chk_finish', orderId: 'ord_finish'});
        return {content: [{type: 'text', text: closed.ok ? closed.checkout.checkoutId : 'err'}]};
      },
    );

    await expect(checkErrors({mode: 'blank_key'}, extra)).rejects.toThrow(TypeError);
    await expect(checkErrors({mode: 'both_targets'}, extra)).rejects.toThrow(TypeError);
    await expect(checkErrors({mode: 'no_cart'}, extra)).rejects.toThrow(TypeError);
    expect((await checkErrors({mode: 'catch_not_admitted'}, extra)).content[0]!.text).toBe('caught:refused');
    expect((await checkErrors({mode: 'close'}, extra)).content[0]!.text).toBe('chk_finish');
    expect(closedId).toBe('chk_finish');
  });

  it('resolves shared carts automatically from config.resolveCart, args.cart_id, and MCP sessionId, and reports cartStatus', async () => {
    const seenCarts: string[] = [];
    const mock = laneMock((on) => {
      on.service(CartService, {
        getCart: async (req) => {
          seenCarts.push(req.cartId);
          return {
            outcome: {
              case: 'cart',
              value: create(CartSchema, {
                cartId: req.cartId,
                currency: 'USD',
                ...(req.cartId === 'frozen_cart' ? {checkoutId: 'chk_frozen_1'} : {}),
                lineItems: [],
              }),
            },
          };
        },
      });
      on.service(CheckoutService, {
        getCheckout: async (req) => ({
          outcome: {
            case: 'read',
            value: {
              checkout: {
                checkoutId: req.checkoutId,
                cartId: 'frozen_cart',
                resource: RESOURCE.href,
                currency: 'USD',
                maximumTotalCents: 500n,
                state: 2,
                createdAt: {seconds: 1700000000n, nanos: 0},
                updatedAt: {seconds: 1700000000n, nanos: 0},
              },
            },
          },
        }),
      });
    });

    type SessionExtra = Extra & {sessionId?: string; requestInfo?: {headers?: Record<string, string>}};
    const lane = createLanePayments<SessionExtra>({
      auth: {type: 'bearer_api_key', apiKey: 'sk_test_auto'},
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const inspect = lane.tool<{cart_id?: string}>(
      {name: 'inspect_cart'},
      async (_args, ctx) => {
        const st = await ctx.cartStatus();
        return {content: [{type: 'text', text: JSON.stringify({cartId: st.cartId, status: st.status, checkoutId: st.checkout?.checkoutId ?? null})}]};
      },
    );

    expect(parsed(await inspect({cart_id: 'from_arg'}, extra))).toEqual({cartId: 'from_arg', status: 'open', checkoutId: null});
    expect(parsed(await inspect({}, {...extra, sessionId: 'sess_mcp_1'}))).toEqual({cartId: 'sess_mcp_1', status: 'open', checkoutId: null});
    expect(parsed(await inspect({}, {...extra, requestInfo: {headers: {'Mcp-Session-Id': 'frozen_cart'}}}))).toEqual({
      cartId: 'frozen_cart',
      status: 'authorized',
      checkoutId: 'chk_frozen_1',
    });

    const laneWithResolver = createLanePayments<SessionExtra>({
      auth: {type: 'bearer_api_key', apiKey: 'sk_test_auto'},
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
      resolveCart: async (ctx) => (ctx.sessionId ? `custom:${ctx.sessionId}` : null),
    });
    const inspectConfigured = laneWithResolver.tool<Record<string, never>>(
      {name: 'inspect_configured'},
      async (_args, ctx) => {
        const st = await ctx.cartStatus();
        return {content: [{type: 'text', text: JSON.stringify({cartId: st.cartId, status: st.status})}]};
      },
    );
    expect(parsed(await inspectConfigured({}, {...extra, sessionId: 's9'}))).toEqual({cartId: 'custom:s9', status: 'open'});
    expect(seenCarts).toEqual(['from_arg', 'sess_mcp_1', 'frozen_cart', 'custom:s9']);
  });
});
