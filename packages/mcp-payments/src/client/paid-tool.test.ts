import {create} from '@bufbuild/protobuf';
import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {
  ApprovalRequiredSchema,
  BillingService,
  CheckoutService,
  CheckoutState,
  CloseStatus,
  QuoteService,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {CheckoutSessionStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  createLanePayments,
  PaymentNotAdmitted,
  type CallerIdentity,
  type McpToolResult,
} from '../index.js';
import {generateLaneKeyPair} from '../signing.js';
import type {OpenPaymentMandate} from '../ap2.js';
import {requiredFields} from '../checkout/handoff.js';
import {HandoffStatus} from '../definitions.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import {instantToProto} from '../lib/proto.js';
import {DiscountPrice, FixedPrice, VariablePrice} from '../line-items/prices.js';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {ChargeReceipt, PaymentReceiptMandate} from '../mandates/receipts.js';
import {LANE_PROCESSOR, LANE_WALLET} from '../transport/providers.js';
import {frozenAnswer, laneMock} from '../../fixtures/lane-mock.fixture.js';
import {templateProcessor} from '../../fixtures/template-processor.fixture.js';
import {GUEST_REF, SANDBOX_TRY} from './guest.js';
import {PAID_TOOL_CLAIM_LEASE_SECONDS, PAID_TOOL_HANDLER_DEADLINE_SECONDS, paidTool} from './paid-tool.js';

const RESOURCE = new URL('https://tools.paid.example/mcp');
const PROCESSOR = LANE_PROCESSOR.keys!.issuer;
const ALICE: CallerIdentity = {sub: 'usr_paid_unit', clientResource: 'https://agent.example/mcp'};
type Extra = {caller: CallerIdentity | null};
const extra: Extra = {caller: ALICE};
const CONTRACT_HASH = `sha256:${'b'.repeat(64)}`;
const parsed = (r: McpToolResult) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

async function buildAuthorizedCheckout(
  checkoutId: string,
  quoteId: string,
  lineItems: CartMandate['line_items'],
  issuedAt: number,
  toolName = 'generate_report',
) {
  const [merchantKey, walletKey, procKey] = await Promise.all([
    generateLaneKeyPair({kid: `m_${checkoutId}`}),
    generateLaneKeyPair({kid: `w_${checkoutId}`}),
    generateLaneKeyPair({kid: `p_${checkoutId}`}),
  ]);
  const maximumTotalCents = lineItems.reduce((sum, l) => sum + Math.max(0, l.price.expectedCents), 0) || 500;
  const toolCall = {tool_name: toolName, args_hash: '0'.repeat(64)};
  const cartHash = await computeCartHash({
    resource: RESOURCE.href,
    checkoutId,
    sessionOwner: ALICE.sub,
    environment: 'sandbox',
    lineItems,
    maximumTotalCents,
    toolCall,
    acceptedProcessors: [PROCESSOR],
    acceptedWallets: [LANE_WALLET.keys!.issuer],
  });
  const cartMandateJws = await signJws(
    merchantKey,
    new CartMandate({
      iss: RESOURCE.href,
      sub: ALICE.sub,
      aud: PROCESSOR,
      jti: `cm_${checkoutId}`,
      iat: issuedAt,
      exp: issuedAt + 900,
      checkout_id: checkoutId,
      cart_hash: cartHash,
      environment: 'sandbox',
      currency: 'USD',
      maximum_total_cents: maximumTotalCents,
      line_items: lineItems,
      tool_call: toolCall,
      accepted_processors: [PROCESSOR],
      accepted_wallets: [LANE_WALLET.keys!.issuer],
    }),
  );
  const pm: OpenPaymentMandate = {
    vct: 'mandate.payment.open.1',
    iss: LANE_WALLET.keys!.issuer,
    sub: ALICE.sub,
    aud: PROCESSOR,
    jti: `pm_${checkoutId}`,
    iat: issuedAt,
    exp: issuedAt + 3600,
    checkout_id: checkoutId,
    environment: 'sandbox',
    constraints: {
      'payment.budget': {currency: 'USD', max: maximumTotalCents},
      'payment.allowed_payees': {allowed: [RESOURCE.href]},
      'payment.reference': {conditional_transaction_id: cartHash},
    },
  };
  const paymentMandateJws = await signJws(walletKey, {jwtType: 'mandate+sd-jwt', toJwtClaims: () => pm});
  const paymentReceiptJws = await signJws(
    procKey,
    new PaymentReceiptMandate({
      iss: PROCESSOR,
      aud: RESOURCE.href,
      jti: `pr_${checkoutId}`,
      iat: issuedAt,
      exp: issuedAt + 3600,
      payment_mandate_id: `pm_${checkoutId}`,
      payment_id: `pay_${checkoutId}`,
      payment_status: {status: 'funds_held'},
      payment_method_details: {environment: 'sandbox', cart_hash: cartHash, checkout_id: checkoutId},
    }),
  );
  return {
    merchantKey,
    cartHash,
    maximumTotalCents,
    authorized: {
      checkout: {
        checkoutId,
        version: 2,
        state: CheckoutState.AUTHORIZED,
        updatedAt: instantToProto(instantFromUnixSeconds(issuedAt), 'updated_at'),
        cartMandateJws,
        quoteId,
        authorization: {
          paymentMandateId: `pm_${checkoutId}`,
          paymentId: `pay_${checkoutId}`,
          processorClientId: PROCESSOR,
          authorizedAt: instantToProto(instantFromUnixSeconds(issuedAt), 'authorized_at'),
        },
      },
      session: {
        checkoutId,
        status: CheckoutSessionStatus.AUTHORIZED,
        amountCents: BigInt(maximumTotalCents),
        currency: 'USD',
        chargeCount: 0,
        paymentMandateJws,
        paymentReceiptJws,
        subscriptions: [],
      },
      lineItems: [],
      authorization: {
        budgetCents: BigInt(maximumTotalCents),
        recordedCents: 0n,
        remainingCents: BigInt(maximumTotalCents),
        capturedCents: 0n,
        expectedTotalCents: BigInt(maximumTotalCents),
        expiresAt: instantToProto(instantFromUnixSeconds(issuedAt + 3600), 'expires_at'),
      },
    },
  };
}

function handoffOutcome(checkoutId: string, lineItems: CartMandate['line_items'], toolName = 'generate_report') {
  const max = lineItems.reduce((sum, l) => sum + Math.max(0, l.price.expectedCents), 0) || 500;
  const checkoutUrl = `https://pay.getonlane.com/checkouts/${checkoutId}.cap`;
  return {
    outcome: {
      case: 'approvalRequired' as const,
      value: create(
        ApprovalRequiredSchema,
        requiredFields({
          status: HandoffStatus.PaymentRequired,
          merchant_mcp_url: RESOURCE.href,
          checkout_id: checkoutId,
          tool: toolName,
          maximum_total_cents: max,
          expected_total_cents: max,
          currency: 'USD',
          line_items: lineItems,
          accepted_processors: [{processor_client_id: PROCESSOR, name: 'Lane Pay'}],
          checkout_url: checkoutUrl,
          wallets: [{wallet_id: 'lane', name: 'Lane Wallet', checkout_url: checkoutUrl, tool: LANE_WALLET.wallet!.approvalMcpTool}],
          next_step: 'Ask the buyer to approve payment and retry.',
        }),
      ),
    },
  };
}

async function signedReceiptProto(
  merchantKey: Awaited<ReturnType<typeof generateLaneKeyPair>>,
  input: {checkoutId: string; lineItemId: string; idempotencyKey: string; amountCents: number; iat: number; jti?: string; reason?: string},
) {
  const receipt = new ChargeReceipt({
    iss: RESOURCE.href,
    jti: input.jti ?? `rcp_${input.checkoutId}_${input.lineItemId}`,
    iat: input.iat,
    checkout_id: input.checkoutId,
    payment_mandate_id: `pm_${input.checkoutId}`,
    line_item_id: input.lineItemId,
    amount_cents: input.amountCents,
    idempotency_key: input.idempotencyKey,
    ...(input.reason ? {reason: input.reason} : {}),
  });
  const jws = await signJws(merchantKey, receipt);
  return {
    id: receipt.id,
    checkoutId: receipt.checkout_id,
    paymentMandateId: receipt.payment_mandate_id,
    lineItemId: receipt.line_item_id,
    amountCents: BigInt(receipt.amount_cents),
    idempotencyKey: receipt.idempotency_key,
    ...(receipt.reason !== undefined ? {reason: receipt.reason} : {}),
    jws,
  };
}

describe('a fixed paidTool claims the approval before the handler', () => {
  const BASE_NOW = 1_750_000_000;
  const FIXED_LINE: CartMandate['line_items'] = [
    {id: 'tool:generate_report', version: 1, title: 'generate_report', quantity: 1, price: new FixedPrice({amount_cents: 500})},
  ];

  it('bills fixed lines under <checkoutId>:<line.id> before running the handler and closes only after handler success', async () => {
    const auth = await buildAuthorizedCheckout('chk_order_1', 'generate_report:args', FIXED_LINE, BASE_NOW);
    const events: string[] = [];
    const seenKeys: string[] = [];
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, 'chk_order_1'),
      });
      on.service(CheckoutService, {
        openCheckout: async () => ({outcome: {case: 'authorized', value: auth.authorized}}),
        closeCheckout: async (req) => {
          events.push(`close:${req.checkoutId}`);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.DELIVERED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: auth.cartHash,
                paymentMandateId: 'pm_chk_order_1',
                confirmedAt: instantToProto(instantFromUnixSeconds(BASE_NOW), 'confirmed_at'),
                checkout: {...auth.authorized.checkout, state: CheckoutState.CLOSED},
              },
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          const key = req.idempotencyKey ?? '';
          events.push(`charge:${key}`);
          seenKeys.push(key);
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                chargeReceipt: await signedReceiptProto(auth.merchantKey, {
                  checkoutId: req.checkoutId,
                  lineItemId: req.lineItemId ?? 'tool:generate_report',
                  idempotencyKey: key,
                  amountCents: 500,
                  iat: BASE_NOW,
                }),
                authorization: {
                  ...auth.authorized.authorization,
                  recordedCents: 500n,
                  remainingCents: 0n,
                },
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid',
      clientSecret: 'mcps_test_paid',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });
    const run = lane.paidTool<{ticker: string}>({name: 'generate_report', price: 500}, async (args, paid) => {
      events.push(`handler:${paid.checkoutId}:${paid.authorization?.recordedCents ?? -1}`);
      return `report:${args.ticker}`;
    });

    const out = await run({ticker: 'NVDA'}, extra);
    expect(out.isError).toBeUndefined();
    expect(out.content[0]!.text).toBe('report:NVDA');
    expect(seenKeys).toEqual(['chk_order_1:tool:generate_report']);
    expect(events).toEqual([
      'charge:chk_order_1:tool:generate_report',
      'handler:chk_order_1:500',
      'close:chk_order_1',
    ]);
  });

  it('skips the handler and returns approval_replayed when the claim is a duplicate within the 15-minute lease', async () => {
    let clockSec = BASE_NOW;
    const auth = await buildAuthorizedCheckout('chk_dup_1', 'generate_report:args', FIXED_LINE, BASE_NOW);
    const cancels: string[] = [];
    const closes: string[] = [];
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, 'chk_dup_1'),
      });
      on.service(CheckoutService, {
        openCheckout: async () => ({outcome: {case: 'authorized', value: auth.authorized}}),
        cancelCheckout: async (req) => {
          cancels.push(req.checkoutId);
          return {outcome: {case: 'cancelled', value: {checkoutId: req.checkoutId, checkout: {...auth.authorized.checkout, state: CheckoutState.CANCELLED}}}};
        },
        closeCheckout: async (req) => {
          closes.push(req.checkoutId);
          return {outcome: {case: 'refusal', value: {code: RefusalCode.CHECKOUT_CLOSED, message: 'unexpected'}}};
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => ({
          outcome: {
            case: 'recorded',
            value: {
              duplicate: true,
              chargeReceipt: await signedReceiptProto(auth.merchantKey, {
                checkoutId: req.checkoutId,
                lineItemId: req.lineItemId ?? 'tool:generate_report',
                idempotencyKey: req.idempotencyKey ?? '',
                amountCents: 500,
                iat: BASE_NOW,
                reason: 'paid_tool_claim:another-call',
              }),
            },
          },
        }),
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid',
      clientSecret: 'mcps_test_paid',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });
    let runs = 0;
    const run = paidTool<{ticker: string}, Extra>(
      (x) => x.caller,
      (caller) => lane.as(caller),
      {name: 'generate_report', price: 500},
      async () => {
        runs++;
        return 'should not run';
      },
      CONTRACT_HASH,
      {now: () => clockSec},
    );

    clockSec = BASE_NOW + PAID_TOOL_CLAIM_LEASE_SECONDS - 40;
    const res = await run({ticker: 'NVDA'}, extra);
    expect(res.isError).toBe(true);
    expect(parsed(res)).toEqual({
      error: 'approval_replayed',
      message:
        'another call of "generate_report" already claimed checkout "chk_dup_1"; that call delivers, or the claim ends in 40 seconds and the next call asks for a new approval',
      retry_after_seconds: 40,
    });
    expect(runs).toBe(0);
    expect(cancels).toEqual([]);
    expect(closes).toEqual([]);
  });

  it('runs the handler once when the response of its own claim is lost, and refuses the claim of another call', async () => {
    const auth = await buildAuthorizedCheckout('chk_lost_1', 'generate_report:args', FIXED_LINE, BASE_NOW);
    const recorded = new Map<string, Awaited<ReturnType<typeof signedReceiptProto>>>();
    const reasons: (string | undefined)[] = [];
    const closes: string[] = [];
    let emitChargeHttpAttempts = 0;
    let dropFirstEmitChargeResponse = true;

    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, 'chk_lost_1'),
      });
      on.service(CheckoutService, {
        openCheckout: async () => ({outcome: {case: 'authorized', value: auth.authorized}}),
        closeCheckout: async (req) => {
          closes.push(req.checkoutId);
          return {
            outcome: {
              case: 'closed',
              value: {
                status: CloseStatus.DELIVERED,
                orderId: req.orderId,
                checkoutId: req.checkoutId,
                cartHash: auth.cartHash,
                paymentMandateId: 'pm_chk_lost_1',
                confirmedAt: instantToProto(instantFromUnixSeconds(BASE_NOW), 'confirmed_at'),
                checkout: {...auth.authorized.checkout, state: CheckoutState.CLOSED},
              },
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          const key = req.idempotencyKey ?? '';
          reasons.push(req.reason);
          const existing = recorded.get(key);
          if (existing) {
            return {outcome: {case: 'recorded', value: {duplicate: true, chargeReceipt: existing}}};
          }
          const receipt = await signedReceiptProto(auth.merchantKey, {
            checkoutId: req.checkoutId,
            lineItemId: req.lineItemId ?? 'tool:generate_report',
            idempotencyKey: key,
            amountCents: 500,
            iat: BASE_NOW,
            ...(req.reason ? {reason: req.reason} : {}),
          });
          recorded.set(key, receipt);
          return {outcome: {case: 'recorded', value: {duplicate: false, chargeReceipt: receipt}}};
        },
      });
    });

    const fetchWithLostResponse: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/EmitCharge')) {
        emitChargeHttpAttempts++;
        const response = await mock.fetch(input, init);
        if (dropFirstEmitChargeResponse) {
          dropFirstEmitChargeResponse = false;
          throw new TypeError('connection reset after server recorded charge');
        }
        return response;
      }
      return mock.fetch(input, init);
    };

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid',
      clientSecret: 'mcps_test_paid',
      resource: RESOURCE,
      fetchImpl: fetchWithLostResponse,
      resolveCaller: (x) => x.caller,
    });
    let runs = 0;
    const run = paidTool<{ticker: string}, Extra>(
      (x) => x.caller,
      (caller) => lane.as(caller),
      {name: 'generate_report', price: 500},
      async () => {
        runs++;
        return 'delivered';
      },
      CONTRACT_HASH,
      {now: () => BASE_NOW + 60},
    );

    const own = await run({ticker: 'NVDA'}, extra);
    expect(own.content[0]!.text).toBe('delivered');
    expect(emitChargeHttpAttempts).toBe(2);
    expect(reasons[0]).toMatch(/^paid_tool_claim:/);
    expect(reasons[1]).toBe(reasons[0]);
    expect(runs).toBe(1);
    expect(closes).toEqual(['chk_lost_1']);

    const other = await run({ticker: 'NVDA'}, extra);
    expect(parsed(other)).toMatchObject({error: 'approval_replayed', retry_after_seconds: PAID_TOOL_CLAIM_LEASE_SECONDS - 60});
    expect(reasons[2]).not.toBe(reasons[0]);
    expect(runs).toBe(1);
    expect(closes).toEqual(['chk_lost_1']);
  });

  it('retries the claim in the same call when a transient 503 fails before the server records it', async () => {
    const auth = await buildAuthorizedCheckout('chk_503_1', 'generate_report:args', FIXED_LINE, BASE_NOW);
    let emitChargeHttpAttempts = 0;
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, 'chk_503_1'),
      });
      on.service(CheckoutService, {
        openCheckout: async () => ({outcome: {case: 'authorized', value: auth.authorized}}),
        closeCheckout: async (req) => ({
          outcome: {
            case: 'closed',
            value: {
              status: CloseStatus.DELIVERED,
              orderId: req.orderId,
              checkoutId: req.checkoutId,
              cartHash: auth.cartHash,
              paymentMandateId: 'pm_chk_503_1',
              confirmedAt: instantToProto(instantFromUnixSeconds(BASE_NOW), 'confirmed_at'),
              checkout: {...auth.authorized.checkout, state: CheckoutState.CLOSED},
            },
          },
        }),
      });
      on.service(BillingService, {
        emitCharge: async (req) => ({
          outcome: {
            case: 'recorded',
            value: {
              duplicate: false,
              chargeReceipt: await signedReceiptProto(auth.merchantKey, {
                checkoutId: req.checkoutId,
                lineItemId: req.lineItemId ?? 'tool:generate_report',
                idempotencyKey: req.idempotencyKey ?? '',
                amountCents: 500,
                iat: BASE_NOW,
              }),
            },
          },
        }),
      });
    });

    const fetchWithInitial503: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/EmitCharge')) {
        emitChargeHttpAttempts++;
        if (emitChargeHttpAttempts === 1) {
          return new Response(JSON.stringify({code: 'unavailable', message: 'gateway timeout'}), {
            status: 503,
            headers: {'content-type': 'application/json'},
          });
        }
      }
      return mock.fetch(input, init);
    };

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid',
      clientSecret: 'mcps_test_paid',
      resource: RESOURCE,
      fetchImpl: fetchWithInitial503,
      resolveCaller: (x) => x.caller,
    });
    let runs = 0;
    const run = lane.paidTool<{ticker: string}>({name: 'generate_report', price: 500}, async (args) => {
      runs++;
      return `ok:${args.ticker}`;
    });

    const retried = await run({ticker: 'NVDA'}, extra);
    expect(retried.content[0]!.text).toBe('ok:NVDA');
    expect(emitChargeHttpAttempts).toBe(2);
    expect(runs).toBe(1);
  });

  async function expiredReceiptShop(id: string, refusalMessage: string, claim: {iat: number} | null, clock: {t: number}) {
    const auth = await buildAuthorizedCheckout(`${id}_1`, 'generate_report:args', FIXED_LINE, BASE_NOW);
    const seen = {cancelled: false, cancelReasons: [] as (string | undefined)[], claims: 0, runs: 0};
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, seen.cancelled ? `${id}_2` : `${id}_1`),
      });
      on.service(CheckoutService, {
        openCheckout: async (req) => {
          if (req.checkoutId === `${id}_1`) {
            return {outcome: {case: 'refusal', value: {code: RefusalCode.PAYMENT_RECEIPT_INVALID, message: refusalMessage}}};
          }
          return handoffOutcome(req.checkoutId, FIXED_LINE);
        },
        getCheckout: async () => ({
          outcome: {case: 'read', value: {checkout: auth.authorized.checkout}},
        }),
        cancelCheckout: async (req) => {
          seen.cancelled = true;
          seen.cancelReasons.push(req.reason);
          return {
            outcome: {
              case: 'cancelled',
              value: {checkoutId: req.checkoutId, checkout: {...auth.authorized.checkout, state: CheckoutState.CANCELLED}},
            },
          };
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          seen.claims++;
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: claim !== null,
                chargeReceipt: await signedReceiptProto(auth.merchantKey, {
                  checkoutId: req.checkoutId,
                  lineItemId: req.lineItemId ?? 'tool:generate_report',
                  idempotencyKey: req.idempotencyKey ?? '',
                  amountCents: 500,
                  iat: claim?.iat ?? clock.t,
                  reason: claim ? 'paid_tool_claim:another-call' : req.reason,
                }),
              },
            },
          };
        },
      });
    });
    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid',
      clientSecret: 'mcps_test_paid',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });
    const run = paidTool<{ticker: string}, Extra>(
      (x) => x.caller,
      (caller) => lane.as(caller),
      {name: 'generate_report', price: 500},
      async () => {
        seen.runs++;
        return 'never';
      },
      CONTRACT_HASH,
      {now: () => clock.t},
    );
    return {run, seen};
  }

  it('measures the lease of an expired payment receipt from the claim that the processor answers, not from the authorization', async () => {
    const claimedAt = BASE_NOW + PAID_TOOL_CLAIM_LEASE_SECONDS + 500;
    const clock = {t: claimedAt + PAID_TOOL_CLAIM_LEASE_SECONDS - 1};
    const {run, seen} = await expiredReceiptShop('chk_expired_rcp', 'AP2 PaymentReceipt has expired; checkout "chk_expired_rcp_1" stays authorized until the merchant closes or cancels it', {iat: claimedAt}, clock);

    const beforeLease = await run({ticker: 'NVDA'}, extra);
    expect(beforeLease.isError).toBe(true);
    expect(parsed(beforeLease)).toMatchObject({error: 'payment_receipt_invalid'});
    expect(seen.cancelled).toBe(false);

    clock.t = claimedAt + PAID_TOOL_CLAIM_LEASE_SECONDS;
    const afterLease = await run({ticker: 'NVDA'}, extra);
    expect(afterLease.isError).toBeUndefined();
    expect(parsed(afterLease)).toMatchObject({status: 'payment_required', checkout_id: 'chk_expired_rcp_2'});
    expect(seen.cancelReasons).toEqual(['claim_lease_expired']);
    expect(seen.runs).toBe(0);
  });

  it('replaces a checkout with an expired payment receipt at once when no other call claimed it', async () => {
    const clock = {t: BASE_NOW + 3700};
    const {run, seen} = await expiredReceiptShop('chk_unclaimed', 'AP2 PaymentReceipt has expired', null, clock);

    const replaced = await run({ticker: 'NVDA'}, extra);
    expect(parsed(replaced)).toMatchObject({status: 'payment_required', checkout_id: 'chk_unclaimed_2'});
    expect(seen.cancelReasons).toEqual(['claim_lease_expired']);
    expect(seen.runs).toBe(0);
  });

  it.each([
    'invalid Processor-signed AP2 PaymentReceipt: signature verification failed',
    'AP2 PaymentReceipt status must be "funds_held", "funds_escrowed", or "funds_settled"; got "failed"',
    'AP2 PaymentReceipt payment_mandate_id "pm_other" does not match the open payment mandate jti "pm_chk"',
  ])('keeps the checkout when OpenCheckout refuses the payment receipt for another reason: %s', async (message) => {
    const clock = {t: BASE_NOW + 10 * PAID_TOOL_CLAIM_LEASE_SECONDS};
    const {run, seen} = await expiredReceiptShop('chk_bad_rcp', message, {iat: BASE_NOW}, clock);

    const refused = await run({ticker: 'NVDA'}, extra);
    expect(parsed(refused)).toEqual({error: 'payment_receipt_invalid', message});
    expect(seen.cancelled).toBe(false);
    expect(seen.claims).toBe(0);
    expect(seen.runs).toBe(0);
  });

  it('auto-cancels on isError, respects paid.cancel() without double-cancelling or closing, and cancels before it answers a PaymentNotAdmitted refusal', async () => {
    const auth = await buildAuthorizedCheckout('chk_ctrl_1', 'generate_report:args', FIXED_LINE, BASE_NOW);
    const cancels: string[] = [];
    const closes: string[] = [];
    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, 'chk_ctrl_1'),
      });
      on.service(CheckoutService, {
        openCheckout: async () => ({outcome: {case: 'authorized', value: auth.authorized}}),
        cancelCheckout: async (req) => {
          cancels.push(req.checkoutId);
          return {
            outcome: {
              case: 'cancelled',
              value: {checkoutId: req.checkoutId, checkout: {...auth.authorized.checkout, state: CheckoutState.CANCELLED}},
            },
          };
        },
        closeCheckout: async (req) => {
          closes.push(req.checkoutId);
          return {outcome: {case: 'refusal', value: {code: RefusalCode.CHECKOUT_CLOSED, message: 'unexpected'}}};
        },
      });
      on.service(BillingService, {
        emitCharge: async (req) => ({
          outcome: {
            case: 'recorded',
            value: {
              duplicate: false,
              chargeReceipt: await signedReceiptProto(auth.merchantKey, {
                checkoutId: req.checkoutId,
                lineItemId: req.lineItemId ?? 'tool:generate_report',
                idempotencyKey: req.idempotencyKey ?? '',
                amountCents: 500,
                iat: BASE_NOW,
              }),
            },
          },
        }),
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid',
      clientSecret: 'mcps_test_paid',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });

    const isErrorTool = lane.paidTool<Record<string, never>>({name: 'generate_report', price: 500}, async () => ({
      isError: true,
      content: [{type: 'text', text: 'upstream failure'}],
    }));
    const errRes = await isErrorTool({}, extra);
    expect(errRes.isError).toBe(true);
    expect(errRes.content[0]!.text).toBe('upstream failure');
    expect(cancels).toEqual(['chk_ctrl_1']);
    expect(closes).toEqual([]);

    cancels.length = 0;
    const manualCancelTool = lane.paidTool<{shouldThrow?: boolean}>({name: 'generate_report', price: 500}, async (args, paid) => {
      const res = await paid.cancel({reason: 'out_of_stock'});
      expect(res.ok).toBe(true);
      if (args.shouldThrow) throw new Error('post-cancel abort');
      return 'cancelled cleanly';
    });
    const manualRes = await manualCancelTool({}, extra);
    expect(manualRes.content[0]!.text).toBe('cancelled cleanly');
    expect(cancels).toEqual(['chk_ctrl_1']);
    expect(closes).toEqual([]);

    cancels.length = 0;
    await expect(manualCancelTool({shouldThrow: true}, extra)).rejects.toThrow('post-cancel abort');
    expect(cancels).toEqual(['chk_ctrl_1']);
    expect(closes).toEqual([]);

    cancels.length = 0;
    const notAdmittedTool = lane.paidTool<Record<string, never>>({name: 'generate_report', price: 500}, async () => {
      throw new PaymentNotAdmitted({
        paid: false,
        stage: 'refused',
        errorCode: 'charge_invalid',
        message: 'rejected by nested check',
        response: {isError: true, content: [{type: 'text', text: JSON.stringify({error: 'charge_invalid', message: 'rejected by nested check'})}]},
      });
    });
    const naRes = await notAdmittedTool({}, extra);
    expect(naRes.isError).toBe(true);
    expect(parsed(naRes)).toEqual({error: 'charge_invalid', message: 'rejected by nested check'});
    expect(cancels).toEqual(['chk_ctrl_1']);
  });

  it('bills only fixed lines when non-fixed lines are present, and fails closed without running the handler when no fixed line exists', async () => {
    const mixedLines: CartMandate['line_items'] = [
      {id: 'tool:generate_report', version: 1, title: 'generate_report', quantity: 1, price: new FixedPrice({amount_cents: 500})},
      {id: 'promo', version: 1, title: 'Promo', quantity: 1, applies_to_id: 'tool:generate_report', price: new DiscountPrice({amount_cents: -100})},
    ];
    const variableOnly: CartMandate['line_items'] = [
      {
        id: 'usage',
        version: 1,
        title: 'Usage',
        quantity: 1,
        price: new VariablePrice({billing_terms: 'per call', open: {max_cents_per_charge: 500}, expected_cents: 500}),
      },
    ];
    const mixedAuth = await buildAuthorizedCheckout('chk_mixed_1', 'generate_report:args', mixedLines, BASE_NOW);
    const varAuth = await buildAuthorizedCheckout('chk_var_only', 'generate_report:args', variableOnly, BASE_NOW);
    let current = 'chk_mixed_1';
    const billedLineIds: (string | undefined)[] = [];

    const mock = laneMock((on) => {
      on.service(QuoteService, {
        freezeQuote: async (req) => frozenAnswer(req.quoteId, current),
      });
      on.service(CheckoutService, {
        openCheckout: async (req) => ({
          outcome: {case: 'authorized', value: req.checkoutId === 'chk_mixed_1' ? mixedAuth.authorized : varAuth.authorized},
        }),
        closeCheckout: async (req) => ({
          outcome: {
            case: 'closed',
            value: {
              status: CloseStatus.DELIVERED,
              orderId: req.orderId,
              checkoutId: req.checkoutId,
              cartHash: mixedAuth.cartHash,
              paymentMandateId: `pm_${req.checkoutId}`,
              confirmedAt: instantToProto(instantFromUnixSeconds(BASE_NOW), 'confirmed_at'),
              checkout: {...mixedAuth.authorized.checkout, state: CheckoutState.CLOSED},
            },
          },
        }),
      });
      on.service(BillingService, {
        emitCharge: async (req) => {
          billedLineIds.push(req.lineItemId);
          return {
            outcome: {
              case: 'recorded',
              value: {
                duplicate: false,
                chargeReceipt: await signedReceiptProto(mixedAuth.merchantKey, {
                  checkoutId: req.checkoutId,
                  lineItemId: req.lineItemId ?? 'tool:generate_report',
                  idempotencyKey: req.idempotencyKey ?? '',
                  amountCents: 400,
                  iat: BASE_NOW,
                }),
              },
            },
          };
        },
      });
    });

    const lane = createLanePayments<Extra>({
      clientId: 'mcpc_paid',
      clientSecret: 'mcps_test_paid',
      resource: RESOURCE,
      fetchImpl: mock.fetch,
      resolveCaller: (x) => x.caller,
    });
    let runs = 0;
    const run = lane.paidTool<Record<string, never>>({name: 'generate_report', price: 500}, async () => {
      runs++;
      return 'done';
    });

    const ok = await run({}, extra);
    expect(ok.content[0]!.text).toBe('done');
    expect(billedLineIds).toEqual(['tool:generate_report']);
    expect(runs).toBe(1);

    current = 'chk_var_only';
    const refused = await run({}, extra);
    expect(refused.isError).toBe(true);
    expect(parsed(refused)).toMatchObject({error: 'charge_invalid'});
    expect(runs).toBe(1);
    expect(billedLineIds).toEqual(['tool:generate_report']);
  });
});

describe('the claim lease of a fixed paidTool with a guest reference or a sandbox try retry', () => {
  const resource = new URL('https://merchant.example/mcp');
  const args = {item: 'sample'};
  type Meta = {_meta?: Record<string, unknown>};
  const CHECKOUT_ID = 'lane/checkoutId';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function shop(guest: boolean) {
    const p = await templateProcessor(resource);
    const frozenMs = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(frozenMs);
    const state = {failClose: true, clock: Math.floor(frozenMs / 1000)};
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (state.failClose && url.endsWith('/CloseCheckout')) {
        return new Response(JSON.stringify({code: 'failed_precondition', message: 'the close failed'}), {
          status: 400,
          headers: {'content-type': 'application/json'},
        });
      }
      return p.fetchImpl(input, init);
    };
    const lane = createLanePayments<Meta>({
      clientId: 'mcpc_local',
      clientSecret: 'mcps_test_local',
      resource,
      fetchImpl,
      resolveCaller: (_, helpers) => (guest ? helpers.guestCaller() : {sub: 'account:1'}),
    });
    const run = vi.fn(() => 'delivered');
    const call = paidTool<typeof args, Meta>(
      () => (guest ? lane.guestCaller() : {sub: 'account:1'}),
      (caller) => lane.as(caller),
      {name: 'report', price: 25},
      run,
      CONTRACT_HASH,
      {now: () => state.clock},
    );
    return {p, state, run, call};
  }

  it('runs the handler once when a second call arrives while the first one delivers', async () => {
    const {p, state, call} = await shop(false);
    state.failClose = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run = vi.fn(async () => {
      started();
      await gate;
      return 'delivered';
    });
    const lane = createLanePayments<Meta>({clientId: 'mcpc_local', clientSecret: 'mcps_test_local', resource, fetchImpl: p.fetchImpl});
    const slow = paidTool<typeof args, Meta>(() => ({sub: 'account:1'}), (caller) => lane.as(caller), {name: 'report', price: 25}, run, CONTRACT_HASH);
    await call(args, {});
    await p.approve(p.only().checkoutId);

    const first = slow(args, {});
    await running;
    const second = await slow(args, {});
    expect(parsed(second)).toMatchObject({error: 'approval_replayed'});
    release();
    expect((await first).content[0]!.text).toBe('delivered');
    expect(run).toHaveBeenCalledOnce();
    expect(p.only().charges).toHaveLength(1);
    expect(p.closes).toHaveLength(1);
    expect(p.cancels).toEqual([]);
  });

  it('refuses a guest repeat within the lease, then cancels and answers checkout_closed with no other checkout', async () => {
    const {p, state, run, call} = await shop(true);
    const handoff = await call(args, {});
    const _meta = {[GUEST_REF]: handoff._meta![GUEST_REF]};
    const held = p.only();
    await p.approve(held.checkoutId);
    await expect(call(args, {_meta})).rejects.toMatchObject({code: 'failed_precondition'});
    expect(run).toHaveBeenCalledOnce();
    expect(held.state).toBe('authorized');
    expect(held.charges).toHaveLength(1);

    state.failClose = false;
    state.clock += PAID_TOOL_CLAIM_LEASE_SECONDS - 1;
    expect(parsed(await call(args, {_meta}))).toMatchObject({error: 'approval_replayed'});
    expect(p.cancels).toEqual([]);

    state.clock += 1;
    const expired = await call(args, {_meta});
    expect(expired.isError).toBe(true);
    expect(parsed(expired).error).toBe('checkout_closed');
    expect(parsed(expired).message).toContain('without the guest reference');
    expect(expired._meta).toBeUndefined();
    expect(p.cancels).toEqual([{checkoutId: held.checkoutId, reason: 'claim_lease_expired'}]);
    expect(p.checkouts.size).toBe(1);
    expect(p.freezes).toHaveLength(1);

    expect(parsed(await call(args, {_meta}))).toMatchObject({error: 'checkout_closed'});
    expect(run).toHaveBeenCalledOnce();
    expect(p.closes).toEqual([]);

    const next = await call(args, {});
    expect(parsed(next)).toMatchObject({status: 'payment_required'});
    expect(parsed(next).checkout_id).not.toBe(held.checkoutId);
    expect(next._meta![GUEST_REF]).not.toBe(_meta[GUEST_REF]);
  });

  it('refuses a try retry within the lease, then cancels and answers checkout_closed with no other checkout', async () => {
    const {p, state, run, call} = await shop(false);
    const handoff = await call(args, {_meta: {[SANDBOX_TRY]: true}});
    const held = p.only();
    expect(handoff._meta![SANDBOX_TRY]).toMatchObject({checkout_id: held.checkoutId});
    await p.approve(held.checkoutId);
    const _meta = {[SANDBOX_TRY]: true, [CHECKOUT_ID]: held.checkoutId};
    await expect(call(args, {_meta})).rejects.toMatchObject({code: 'failed_precondition'});
    expect(run).toHaveBeenCalledOnce();

    state.failClose = false;
    state.clock += PAID_TOOL_CLAIM_LEASE_SECONDS - 1;
    expect(parsed(await call(args, {_meta}))).toMatchObject({error: 'approval_replayed'});
    expect(p.cancels).toEqual([]);

    state.clock += 1;
    const freezes = p.freezes.length;
    const expired = await call(args, {_meta});
    expect(expired.isError).toBe(true);
    expect(parsed(expired).error).toBe('checkout_closed');
    expect(parsed(expired).message).toContain('without the checkout id');
    expect(expired._meta).toBeUndefined();
    expect(p.cancels).toEqual([{checkoutId: held.checkoutId, reason: 'claim_lease_expired'}]);
    expect(p.freezes).toHaveLength(freezes + 1);
    expect(p.checkouts.size).toBe(1);

    expect((await call(args, {_meta})).isError).toBe(true);
    expect(p.checkouts.size).toBe(1);
    expect(run).toHaveBeenCalledOnce();

    const next = await call(args, {_meta: {[SANDBOX_TRY]: true}});
    expect(parsed(next)).toMatchObject({status: 'payment_required'});
    expect(next._meta![SANDBOX_TRY]).toMatchObject({checkout_id: expect.not.stringMatching(new RegExp(`^${held.checkoutId}$`))});
  });

  it('replaces the checkout of a signed-in caller after the lease and answers the new handoff', async () => {
    const {p, state, run, call} = await shop(false);
    await call(args, {});
    const held = p.only();
    await p.approve(held.checkoutId);
    await expect(call(args, {})).rejects.toMatchObject({code: 'failed_precondition'});
    state.failClose = false;
    state.clock += PAID_TOOL_CLAIM_LEASE_SECONDS;
    const next = await call(args, {});
    expect(parsed(next)).toMatchObject({status: 'payment_required'});
    expect(parsed(next).checkout_id).not.toBe(held.checkoutId);
    expect(p.cancels).toEqual([{checkoutId: held.checkoutId, reason: 'claim_lease_expired'}]);
    expect(run).toHaveBeenCalledOnce();
  });

  describe('the handler deadline', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('aborts a handler that is still running at the deadline, cancels its checkout, and sells one delivery for one capture', async () => {
      vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
      const {p, state} = await shop(false);
      state.failClose = false;
      let deliveries = 0;
      let slow = true;
      let started!: (signal: AbortSignal) => void;
      const running = new Promise<AbortSignal>((resolve) => {
        started = resolve;
      });
      const lane = createLanePayments<Meta>({clientId: 'mcpc_local', clientSecret: 'mcps_test_local', resource, fetchImpl: p.fetchImpl});
      const call = paidTool<typeof args, Meta>(
        () => ({sub: 'account:1'}),
        (caller) => lane.as(caller),
        {name: 'report', price: 25},
        async (_args, paid) => {
          if (slow) {
            slow = false;
            started(paid.signal);
            await new Promise((_, reject) => paid.signal.addEventListener('abort', () => reject(paid.signal.reason)));
          }
          deliveries++;
          return 'delivered';
        },
        CONTRACT_HASH,
        {now: () => state.clock},
      );
      await call(args, {});
      const firstCheckout = p.only().checkoutId;
      await p.approve(firstCheckout);

      const first = call(args, {});
      const signal = await running;
      expect(signal.aborted).toBe(false);
      state.clock += PAID_TOOL_HANDLER_DEADLINE_SECONDS;
      await vi.advanceTimersByTimeAsync(PAID_TOOL_HANDLER_DEADLINE_SECONDS * 1000);
      const late = await first;
      expect(signal.aborted).toBe(true);
      expect(late.isError).toBe(true);
      expect(parsed(late).error).toBe('checkout_closed');
      expect(parsed(late).message).toContain(`did not finish in ${PAID_TOOL_HANDLER_DEADLINE_SECONDS} seconds`);
      expect(p.cancels).toEqual([{checkoutId: firstCheckout, reason: 'handler_deadline_exceeded'}]);
      expect(p.closes).toEqual([]);

      state.clock = state.clock - PAID_TOOL_HANDLER_DEADLINE_SECONDS + PAID_TOOL_CLAIM_LEASE_SECONDS;
      const second = await call(args, {});
      expect(parsed(second)).toMatchObject({status: 'payment_required'});
      const secondCheckout = parsed(second).checkout_id as string;
      expect(secondCheckout).not.toBe(firstCheckout);
      await p.approve(secondCheckout);
      expect((await call(args, {})).content[0]!.text).toBe('delivered');

      expect(deliveries).toBe(1);
      expect(p.closes).toHaveLength(1);
      expect(p.cancels).toHaveLength(1);
    });
  });

  it('answers checkout_closed, not a request for approval, when the checkout is cancelled while the handler delivers', async () => {
    const {p, state} = await shop(false);
    state.failClose = false;
    const lane = createLanePayments<Meta>({clientId: 'mcpc_local', clientSecret: 'mcps_test_local', resource, fetchImpl: p.fetchImpl});
    const call = paidTool<typeof args, Meta>(
      () => ({sub: 'account:1'}),
      (caller) => lane.as(caller),
      {name: 'report', price: 25},
      async (_args, paid) => {
        await lane.as({sub: 'account:1'}).cancel({checkoutId: paid.checkoutId, reason: 'another_process'});
        return 'delivered';
      },
      CONTRACT_HASH,
    );
    await call(args, {});
    const held = p.only();
    await p.approve(held.checkoutId);

    const res = await call(args, {});
    expect(res.isError).toBe(true);
    expect(parsed(res).error).toBe('checkout_closed');
    expect(parsed(res).message).toContain('delivered, but checkout');
    expect(parsed(res).message).toContain('nothing was billed');
    expect(p.closes).toEqual([]);
  });
});
