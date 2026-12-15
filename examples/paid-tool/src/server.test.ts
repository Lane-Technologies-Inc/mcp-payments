import {createHmac} from 'node:crypto';
import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {FixedPrice, computeProofHash, exportPublicJwks, generateLaneKeyPair, type CallerIdentity, type LaneKeyPair, type ProofEvidence} from '@getonlane/mcp-payments';
import {HandoffStatus, PaymentReceiptStatusValue} from '../../../packages/mcp-payments/src/definitions.js';
import {verifyCartMandateJws} from '../../../packages/mcp-payments/src/mandates/cart-mandate.js';
import {verifyDeliveryAttestationJws, verifyOrderConfirmationJws} from '../../../packages/mcp-payments/src/mandates/receipts.js';
import {CartMandate, computeCartHash, decodeCartMandateJws} from '../../../packages/mcp-payments/src/mandates/cart-mandate.js';
import {ChargeReceipt, DeliveryAttestationMandate, OrderConfirmationMandate} from '../../../packages/mcp-payments/src/mandates/receipts.js';
import {openPaymentMandateFromClaims} from '../../../packages/mcp-payments/src/mandates/open-payment-mandate.js';
import {signPaymentReceiptJws, signSdJwtMandate} from '../../../packages/mcp-payments/fixtures/sd-jwt.fixture.js';
import {
  BillingService,
  CheckoutService,
  CloseStatus,
  PaymentAuthorizedSchema,
  PaymentRequiredSchema,
  RequirePaymentRequestSchema,
  type OpenCheckoutRequest,
  type RequirePaymentRequest,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {SigningRequiredSchema, type SignedMandate as ProtoSignedMandate} from '@getonlane/mcp-payments-proto/common/v1';
import {Checkout, type CheckoutSession} from '../../../packages/mcp-payments/src/checkout/checkout.js';
import {authorizedFields, requiredFields} from '../../../packages/mcp-payments/src/checkout/handoff.js';
import {BasePrice, lineItemFromWire} from '../../../packages/mcp-payments/src/line-items/prices.js';
import {definitionOf} from '../../../packages/mcp-payments/src/line-items/line-items.js';
import {instantFromUnixSeconds} from '../../../packages/mcp-payments/src/lib/instant.js';
import {stableJson} from '../../../packages/mcp-payments/src/lib/json.js';
import {
  CheckoutSessionStatus,
  CheckoutState,
  buyerFieldCodec,
  instantToProto,
  mandateKindCodec,
  type SignableMandateKind,
} from '../../../packages/mcp-payments/src/lib/proto.js';
import {laneMock, laneProcessorRoutes, type LaneMockRegistrar, type ProcessorCall} from '../../../packages/mcp-payments/fixtures/lane-mock.fixture.js';
import {createPaidToolServer} from './server.js';

const signingRequired = (checkoutId: string, mandates: readonly {kind: SignableMandateKind; jwtType: string; claims: Readonly<Record<string, unknown>>}[]) =>
  create(SigningRequiredSchema, {
    checkoutId,
    mandates: mandates.map((m) => ({kind: mandateKindCodec.toProto(m.kind), jwtType: m.jwtType, canonicalClaimsJson: new TextEncoder().encode(stableJson(m.claims))})),
  });

const readSigned = (list: readonly ProtoSignedMandate[]) =>
  list.map((m) => ({kind: mandateKindCodec.fromProto(m.kind, 'signed_mandate.kind'), jws: m.jws}));

const RESOURCE = 'https://tools.example/mcp';
const AGENT_CLIENT = 'https://id.lane.xyz/c/claude';
const PROCESSOR_CLIENT = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const BUYER_SUB = 'user_tool_1';
const WEBHOOK_SECRET = `whsec_${Buffer.alloc(32, 'paid_tool').toString('base64')}`;

type CheckoutRecord = {
  checkoutId: string;
  cartId: string;
  cartMandateJws: string;
  bundle: CheckoutSession;
  orderConfirmationJws?: string;
  deliveryAttestationJws?: string;
};

/**
 * Fake Lane Connect API serving `CheckoutService`, `BillingService`, `DisputeService`, and `PaymentMethodService`
 * (with `SigningRequired` round-trips for merchant-signed mandates). Verifies that `createPaidToolServer` works as a
 * pure thin Connect client with zero embedded server engine or store.
 */
function fakeLaneConnectApi(keys: {merchant: LaneKeyPair; wallet: LaneKeyPair; processor: LaneKeyPair}) {
  const checkouts = new Map<string, CheckoutRecord>();
  const byCartId = new Map<string, CheckoutRecord>();
  const closes: Array<{checkoutId: string; orderConfirmationJws: string; deliveryAttestationJws?: string}> = [];
  const evidence: ProcessorCall[] = [];
  const charges: Array<{checkoutId: string; lineItemId?: string; amountCents: number}> = [];
  let seq = 0;

  const checkoutRoutes = (router: LaneMockRegistrar) => {
    const requirePayment = async (req: RequirePaymentRequest) => {
      const existing = byCartId.get(req.cartId);
      if (existing && existing.bundle.status === CheckoutSessionStatus.Authorized) {
        const pmClaims = openPaymentMandateFromClaims(JSON.parse(Buffer.from(existing.bundle.payment_mandate_jws!.split('.')[1]!, 'base64url').toString('utf8')));
        const cm = decodeCartMandateJws(existing.cartMandateJws);
        const now = instantFromUnixSeconds(Math.floor(Date.now() / 1000));
        const checkout = new Checkout({
          checkoutId: existing.checkoutId,
          sessionId: existing.cartId,
          version: 2,
          state: CheckoutState.Authorized,
          updatedAt: now,
          cartMandateJws: existing.cartMandateJws,
          approval: {url: existing.bundle.approval_url},
          authorization: {
            paymentMandateId: pmClaims.jti,
            paymentId: 'esc_1',
            processorClientId: PROCESSOR_CLIENT,
            at: now,
          },
        });
        return {
          outcome: {
            case: 'authorized' as const,
            value: create(
              PaymentAuthorizedSchema,
              authorizedFields({
                checkout,
                session: existing.bundle,
                lineItems: cm.line_items,
                buyer: pmClaims.buyer ?? null,
              }),
            ),
          },
        };
      }

      const item = req.item ? definitionOf(req.item) : null;
      if (!item) throw new Error('expected inline line item definition');
      const price = BasePrice.fromProto(req.price, 'price');
      const line = lineItemFromWire({
        id: item.id,
        version: item.version ?? 1,
        title: item.title,
        description: item.description,
        quantity: req.quantity ?? 1,
        price,
        extensions: item.extensions,
      });
      const requiredBuyerFields = [
        ...new Set([
          ...req.requiredBuyerFields.map((f, i) => buyerFieldCodec.fromProto(f, `required_buyer_fields[${i}]`)),
          ...(item.fulfillment?.requiredBuyerFields ?? []),
        ]),
      ];

      const signed = readSigned(req.signedMandates);
      const signedCart = signed.find((m) => m.kind === 'cart');
      if (req.clientSigning && !signedCart) {
        const checkoutId = `chk_paid_tool_${++seq}`;
        const now = Math.floor(Date.now() / 1000);
        const toolCall = {
          tool_name: req.tool,
          args_hash: req.argsHash,
          ...(req.contractHash ? {contract_hash: req.contractHash} : {}),
        };
        const maxTotal = price.quotedCents * (req.quantity ?? 1);
        const cartHash = computeCartHash({
          resource: RESOURCE,
          checkoutId,
          sessionOwner: req.caller!.sub,
          environment: 'sandbox',
          lineItems: [line],
          maximumTotalCents: maxTotal,
          toolCall,
          acceptedProcessors: [PROCESSOR_CLIENT],
          ...(requiredBuyerFields.length ? {requestedBuyerFields: requiredBuyerFields} : {}),
        });
        const unsigned = new CartMandate({
          iss: RESOURCE,
          sub: req.caller!.sub,
          aud: PROCESSOR_CLIENT,
          jti: `cm_${checkoutId}`,
          iat: now,
          exp: now + 900,
          checkout_id: checkoutId,
          cart_hash: cartHash,
          environment: 'sandbox',
          currency: 'USD',
          maximum_total_cents: maxTotal,
          line_items: [line],
          tool_call: toolCall,
          accepted_processors: [PROCESSOR_CLIENT],
          ...(requiredBuyerFields.length ? {requested_buyer_fields: requiredBuyerFields} : {}),
        });
        return {
          outcome: {
            case: 'signingRequired' as const,
            value: signingRequired(checkoutId, [{kind: 'cart', jwtType: unsigned.jwtType, claims: unsigned.toJwtClaims()}]),
          },
        };
      }

      const cm = await verifyCartMandateJws(signedCart!.jws, keys.merchant.publicKey);
      const approvalUrl = `https://checkout.getonlane.com/approve/${encodeURIComponent(cm.checkout_id)}`;
      const record: CheckoutRecord = {
        checkoutId: cm.checkout_id,
        cartId: req.cartId,
        cartMandateJws: signedCart!.jws,
        bundle: {
          checkout_id: cm.checkout_id,
          status: CheckoutSessionStatus.AwaitingApproval,
          approval_url: approvalUrl,
          amount_cents: cm.maximum_total_cents,
          currency: cm.currency,
          charge_count: 0,
        },
      };
      checkouts.set(cm.checkout_id, record);
      byCartId.set(req.cartId, record);

      return {
        outcome: {
          case: 'paymentRequired' as const,
          value: create(
            PaymentRequiredSchema,
            requiredFields({
              status: HandoffStatus.PaymentRequired,
              merchant_mcp_url: RESOURCE,
              checkout_id: cm.checkout_id,
              tool: req.tool,
              maximum_total_cents: cm.maximum_total_cents,
              predicted_budget_cents: cm.predicted_budget_cents,
              currency: cm.currency,
              line_items: cm.line_items,
              ...(cm.requested_buyer_fields ? {requested_buyer_fields: cm.requested_buyer_fields} : {}),
              accepted_processors: [{processor_client_id: PROCESSOR_CLIENT, name: 'Lane Pay'}],
              supported_payment_methods: [
                {
                  method: 'wallet',
                  name: 'Lane Wallet',
                  description: 'Approve checkout in Lane Wallet',
                  tool: 'lane_wallet.approve_checkout',
                  arguments: {checkout_id: cm.checkout_id},
                },
                {
                  method: 'hosted_card',
                  name: 'Card',
                  description: 'Pay with card',
                  approval_url: approvalUrl,
                  save_card_option: 'optional',
                },
              ],
              next_step: 'Ask the user to approve payment and retry.',
            }),
          ),
        },
      };
    };

    const openCheckout = (req: OpenCheckoutRequest) => {
      const line = req.lineItems[0]!;
      return requirePayment(
        create(RequirePaymentRequestSchema, {
          cartId: req.cartId,
          caller: req.caller,
          tool: req.tool ?? '',
          argsHash: req.argsHash ?? '',
          contractHash: req.contractHash,
          item: line.itemRef.case === 'item' ? line.itemRef.value : undefined,
          price: line.price,
          quantity: line.quantity,
          requiredBuyerFields: req.requiredBuyerFields,
          clientSigning: req.clientSigning,
          signedMandates: req.signedMandates,
        }),
      );
    };

    router.service(BillingService, {
      emitCharge: async (req) => {
        const record = checkouts.get(req.checkoutId);
        if (!record) throw new Error(`unknown checkout ${req.checkoutId}`);
        const line = decodeCartMandateJws(record.cartMandateJws).line_items.find((p) => p.id === req.lineItemId)!;
        const amount = req.amountCents === undefined ? (line.price as FixedPrice).amount_cents : Number(req.amountCents);
        const pmClaims = openPaymentMandateFromClaims(JSON.parse(Buffer.from(record.bundle.payment_mandate_jws!.split('.')[1]!, 'base64url').toString('utf8')));
        const unsigned = new ChargeReceipt({
          iss: RESOURCE,
          jti: `rcp_${req.idempotencyKey}`,
          iat: Math.floor(Date.now() / 1000),
          checkout_id: record.checkoutId,
          payment_mandate_id: pmClaims.jti,
          idempotency_key: req.idempotencyKey!,
          ...(req.lineItemId !== undefined ? {line_item_id: req.lineItemId} : {}),
          amount_cents: amount,
        });
        const signed = readSigned(req.signedMandates).find((m) => m.kind === 'charge_receipt');
        if (!signed) {
          return {outcome: {case: 'signingRequired' as const, value: signingRequired(record.checkoutId, [{kind: 'charge_receipt', jwtType: unsigned.jwtType, claims: unsigned.toJwtClaims()}])}};
        }
        charges.push({checkoutId: record.checkoutId, lineItemId: req.lineItemId, amountCents: amount});
        return {outcome: {case: 'recorded' as const, value: {duplicate: false, chargeReceipt: ChargeReceipt.fromJws(signed.jws).toProto()}}};
      },
    });
    router.service(CheckoutService, {
      requirePayment,
      openCheckout,
      closeCheckout: async (req) => {
        const record = checkouts.get(req.checkoutId);
        if (!record) throw new Error(`unknown checkout ${req.checkoutId}`);
        const cm = decodeCartMandateJws(record.cartMandateJws);
        const pmClaims = openPaymentMandateFromClaims(JSON.parse(Buffer.from(record.bundle.payment_mandate_jws!.split('.')[1]!, 'base64url').toString('utf8')));
        const receiptPayload = JSON.parse(Buffer.from(record.bundle.payment_receipt_jws!.split('.')[1]!, 'base64url').toString('utf8')) as {payment_id?: string};
        const now = Math.floor(Date.now() / 1000);
        const signed = readSigned(req.signedMandates);
        const signedOrder = signed.find((m) => m.kind === 'order_confirmation');
        const signedDelivery = signed.find((m) => m.kind === 'delivery_attestation');

        if (req.clientSigning && !signedOrder) {
          const order = new OrderConfirmationMandate({
            iss: RESOURCE,
            sub: cm.sub,
            aud: PROCESSOR_CLIENT,
            jti: `ord_${record.checkoutId}`,
            iat: now,
            exp: now + 900,
            order_id: req.orderId,
            checkout_id: record.checkoutId,
            cart_hash: cm.cart_hash,
            payment_mandate_id: pmClaims.jti,
            ...(receiptPayload.payment_id ? {payment_id: receiptPayload.payment_id} : {}),
            ...(req.proofHash ? {proof_hash: req.proofHash} : {}),
          });
          const mandates: {kind: 'order_confirmation' | 'delivery_attestation'; jwtType: string; claims: Readonly<Record<string, unknown>>}[] = [
            {kind: 'order_confirmation', jwtType: order.jwtType, claims: order.toJwtClaims()},
          ];
          if (req.proofHash) {
            const delivery = new DeliveryAttestationMandate({
              iss: RESOURCE,
              sub: cm.sub,
              aud: PROCESSOR_CLIENT,
              jti: `dlv_${record.checkoutId}`,
              iat: now,
              exp: now + 900,
              order_id: req.orderId,
              checkout_id: record.checkoutId,
              cart_hash: cm.cart_hash,
              proof_hash: req.proofHash,
            });
            mandates.push({kind: 'delivery_attestation', jwtType: delivery.jwtType, claims: delivery.toJwtClaims()});
          }
          return {
            outcome: {
              case: 'signingRequired' as const,
              value: signingRequired(record.checkoutId, mandates),
            },
          };
        }

        await verifyOrderConfirmationJws(signedOrder!.jws, keys.merchant.publicKey);
        if (signedDelivery) await verifyDeliveryAttestationJws(signedDelivery.jws, keys.merchant.publicKey);
        closes.push({
          checkoutId: record.checkoutId,
          orderConfirmationJws: signedOrder!.jws,
          ...(signedDelivery ? {deliveryAttestationJws: signedDelivery.jws} : {}),
        });
        const instant = instantFromUnixSeconds(now);
        const closed = new Checkout({
          checkoutId: record.checkoutId,
          sessionId: record.cartId,
          version: 3,
          state: CheckoutState.Closed,
          updatedAt: instant,
          cartMandateJws: record.cartMandateJws,
          order: {orderId: req.orderId, confirmationJws: signedOrder!.jws},
          ...(signedDelivery ? {delivery: {attestationJws: signedDelivery.jws}} : {}),
        });
        return {
          outcome: {
            case: 'closed' as const,
            value: {
              checkout: closed.toProto(),
              status: req.proofHash ? CloseStatus.DELIVERED : CloseStatus.CLOSED,
              orderId: req.orderId,
              checkoutId: record.checkoutId,
              cartHash: cm.cart_hash,
              paymentMandateId: pmClaims.jti,
              paymentId: receiptPayload.payment_id,
              confirmedAt: instantToProto(instant, 'confirmed_at'),
              ...(req.proofHash ? {proofHash: req.proofHash} : {}),
            },
          },
        };
      },
    });
    laneProcessorRoutes(evidence)(router);
  };

  const fallback = (async () => new Response(null, {status: 202})) as typeof fetch;
  return {checkouts, closes, charges, evidence, fetchImpl: laneMock(checkoutRoutes).fetchOr(fallback)};
}

function makeClient(fetchHandler: (req: Request) => Promise<Response>, token: string) {
  const client = new Client({name: 'test-client', version: '1.0.0'});
  const fetchImpl = (async (url: string | URL, init?: RequestInit) =>
    init?.method === 'GET'
      ? new Response(null, {status: 405})
      : fetchHandler(new Request(url, init))) as typeof fetch;

  return client
    .connect(
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        requestInit: {headers: {authorization: `Bearer ${token}`}},
        fetch: fetchImpl,
      }),
    )
    .then(() => client);
}

describe('Reference Paid-Tool MCP Server (Thin Connect Client with local SigningRequired)', () => {
  it('completes instant paid tool call (`generate_report`) and identity-backed paid tool call (`send_printed_brief`) end-to-end: the client signs the cart mandate on the first call, the wallet and processor approve, and the client signs the order confirmation and delivery attestation on the retry', async () => {
    const [merchantSig, walletIss, procSig] = await Promise.all([
      generateLaneKeyPair({kid: 'pt-sig-1'}),
      generateLaneKeyPair({kid: 'pt-wallet-1'}),
      generateLaneKeyPair({kid: 'pt-proc-1'}),
    ]);

    const outbound = fakeLaneConnectApi({merchant: merchantSig, wallet: walletIss, processor: procSig});
    const srv = createPaidToolServer({
      resource: new URL(RESOURCE),
      clientId: 'mcpc_paid_tool',
      clientSecret: 'mcps_test_paid_tool',
      signingKeys: merchantSig,
      fetchImpl: outbound.fetchImpl,
      webhookSecret: WEBHOOK_SECRET,
      authenticateRequest(req): CallerIdentity | null {
        const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
        if (token === 'agent') return {sub: BUYER_SUB, clientResource: AGENT_CLIENT};
        return null;
      },
    });

    // 1. The merchant serves its own public signing JWKS without bearer auth; /.well-known/lane-catalog.json is NOT publicly served!
    const jwksRes = await srv.fetch(new Request('https://tools.example/.well-known/lane-sig-jwks.json'));
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as {keys: Array<{kid?: string; d?: string}>};
    expect(jwks.keys.map((k) => [k.kid, k.d])).toEqual([['pt-sig-1', undefined]]);
    expect((await srv.fetch(new Request('https://tools.example/.well-known/lane-enc-jwks.json'))).status).toBe(401);

    const catRes = await srv.fetch(new Request('https://tools.example/.well-known/lane-catalog.json'));
    expect(catRes.status).toBe(401);

    const agent = await makeClient(srv.fetch, 'agent');

    // 2. Agent sees no lane/ap2 capability and all tools; the merchant registered every tool contract
    expect(agent.getServerCapabilities()?.experimental?.['lane/ap2']).toBeUndefined();
    expect((await agent.listTools()).tools.map((t) => t.name).sort()).toEqual([
      'book_seat',
      'generate_report',
      'list_tickers',
      'screen_tickers',
      'send_printed_brief',
    ]);

    const handoffRes = (await agent.callTool({
      name: 'generate_report',
      arguments: {ticker: 'MSFT', depth: 'summary'},
    })) as {content: Array<{text: string}>};
    const handoff = JSON.parse(handoffRes.content[0]!.text);
    expect(handoff.status).toBe(HandoffStatus.PaymentRequired);
    expect(handoff.tool).toBe('generate_report');
    expect(handoff.supported_payment_methods).toEqual([
      expect.objectContaining({method: 'wallet', tool: 'lane_wallet.approve_checkout', arguments: {checkout_id: handoff.checkout_id}}),
      expect.objectContaining({method: 'hosted_card', approval_url: `https://checkout.getonlane.com/approve/${handoff.checkout_id}`}),
    ]);
    expect(handoff).not.toHaveProperty('hosted_form_url');

    const created1 = outbound.checkouts.get(handoff.checkout_id)!;
    const cm = await verifyCartMandateJws(created1.cartMandateJws, merchantSig.publicKey);
    expect(cm.tool_call.tool_name).toBe('generate_report');
    expect(cm.tool_call.contract_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(cm.maximum_total_cents).toBe(500);

    const now = Math.floor(Date.now() / 1000);
    const jti = 'pm_report_1';
    const paymentMandate = await signSdJwtMandate({
      signingKey: walletIss,
      typ: 'ap2+payment+jwt',
      disclosures: [],
      payload: {
        vct: 'mandate.payment.open.1',
        iss: 'https://id.lane.xyz',
        sub: cm.sub,
        aud: PROCESSOR_CLIENT,
        jti,
        iat: now,
        exp: cm.exp,
        checkout_id: cm.checkout_id,
        environment: cm.environment,
        constraints: {
          'payment.budget': {max: cm.maximum_total_cents, currency: cm.currency},
          'payment.allowed_payees': {allowed: [RESOURCE]},
          'payment.reference': {conditional_transaction_id: cm.cart_hash},
        },
      },
    });
    const paymentReceipt = await signPaymentReceiptJws(procSig, {
      iss: PROCESSOR_CLIENT,
      aud: RESOURCE,
      iat: now,
      exp: now + 300,
      payment_mandate_id: jti,
      payment_id: 'esc_report_1',
      payment_status: {status: PaymentReceiptStatusValue.FundsEscrowed},
      payment_method_details: {
        rail: 'card_capture_escrow',
        environment: 'sandbox',
        cart_hash: cm.cart_hash,
      },
    });
    created1.bundle = {
      ...created1.bundle,
      status: CheckoutSessionStatus.Authorized,
      payment_mandate_jws: paymentMandate,
      payment_receipt_jws: paymentReceipt,
    };

    const retryCall = (await agent.callTool({
      name: 'generate_report',
      arguments: {ticker: 'MSFT', depth: 'summary'},
    })) as {content: Array<{text: string}>; _meta?: Record<string, unknown>};
    expect(retryCall.content[0]?.text).toContain('MSFT');
    expect(retryCall._meta).toBeUndefined();

    expect(outbound.closes).toHaveLength(1);
    const conf1 = outbound.closes[0]!;
    const verifiedOrder = await verifyOrderConfirmationJws(conf1.orderConfirmationJws, merchantSig.publicKey);
    expect(verifiedOrder.payment_id).toBe('esc_report_1');
    const verifiedDlv = await verifyDeliveryAttestationJws(conf1.deliveryAttestationJws!, merchantSig.publicKey);
    expect(verifiedDlv.proof_hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    // 6. Mandate-native buyer fields (`send_printed_brief`) locked on CartMandate -> disclosed directly on OpenPaymentMandate.buyer!
    const pHandoffRes = (await agent.callTool({
      name: 'send_printed_brief',
      arguments: {ticker: 'NVDA', cart_id: 'cart_brief_1'},
    })) as {content: Array<{text: string}>};
    const pHandoff = JSON.parse(pHandoffRes.content[0]!.text);
    expect(pHandoff.status).toBe(HandoffStatus.PaymentRequired);
    expect(pHandoff.requested_buyer_fields).toEqual(['email', 'shipping_address']);

    const created2 = outbound.checkouts.get(pHandoff.checkout_id)!;
    const cm2 = decodeCartMandateJws(created2.cartMandateJws);
    expect(cm2.requested_buyer_fields).toEqual(['email', 'shipping_address']);

    const pJti = 'pm_print_1';
    const pMandate = await signSdJwtMandate({
      signingKey: walletIss,
      typ: 'ap2+payment+jwt',
      disclosures: [],
      payload: {
        vct: 'mandate.payment.open.1',
        iss: 'https://id.lane.xyz',
        sub: cm2.sub,
        aud: PROCESSOR_CLIENT,
        jti: pJti,
        iat: now,
        exp: cm2.exp,
        checkout_id: cm2.checkout_id,
        environment: cm2.environment,
        constraints: {
          'payment.budget': {max: cm2.maximum_total_cents, currency: cm2.currency},
          'payment.allowed_payees': {allowed: [RESOURCE]},
          'payment.reference': {conditional_transaction_id: cm2.cart_hash},
        },
        buyer: {
          email: 'buyer@example.com',
          shipping_address: {
            line1: '123 Market St',
            city: 'San Francisco',
            region: 'CA',
            postalCode: '94105',
            country: 'US',
          },
        },
      },
    });
    const pReceipt = await signPaymentReceiptJws(procSig, {
      iss: PROCESSOR_CLIENT,
      aud: RESOURCE,
      iat: now,
      exp: now + 300,
      payment_mandate_id: pJti,
      payment_id: 'esc_print_1',
      payment_status: {status: PaymentReceiptStatusValue.FundsEscrowed},
      payment_method_details: {
        environment: 'sandbox',
        cart_hash: cm2.cart_hash,
      },
    });
    created2.bundle = {
      ...created2.bundle,
      status: CheckoutSessionStatus.Authorized,
      payment_mandate_jws: pMandate,
      payment_receipt_jws: pReceipt,
    };

    const pRetryCall = (await agent.callTool({
      name: 'send_printed_brief',
      arguments: {ticker: 'NVDA', cart_id: 'cart_brief_1'},
    })) as {content: Array<{text: string}>; _meta?: Record<string, unknown>};
    expect(pRetryCall.content[0]?.text).toContain('buyer@example.com');
    expect(pRetryCall._meta).toBeUndefined();
    expect(outbound.closes).toHaveLength(2);

    const deliver = ({event: type, ...data}: Record<string, unknown>, signed: boolean) => {
      const rawBody = JSON.stringify({type, timestamp: '2026-12-08T12:00:00.000Z', data});
      const id = `msg_${String(data.dispute_id)}`;
      const t = Math.floor(Date.now() / 1000);
      const v1 = createHmac('sha256', Buffer.from(WEBHOOK_SECRET.slice(6), 'base64')).update(`${id}.${t}.${rawBody}`).digest('base64');
      const headers = signed ? {'webhook-id': id, 'webhook-timestamp': String(t), 'webhook-signature': `v1,${v1}`} : undefined;
      return srv.fetch(new Request('https://tools.example/webhooks/lane', {method: 'POST', body: rawBody, headers}));
    };
    const dispute = {
      event: 'dispute.evidence_requested',
      dispute_id: 'dsp_paid_tool_1',
      checkout_id: handoff.checkout_id,
      payment_id: 'pay_paid_tool_1',
      payment_mandate_id: 'pm_paid_tool_1',
      cart_hash: cm.cart_hash,
      source: 'wallet_dispute',
      reason: 'item_not_as_described',
      amount_cents: 500,
      currency: 'USD',
      respond_by: '2026-12-14T18:00:00.000Z',
      submit_evidence_url: 'https://api.getonlane.com/v1/disputes/dsp_paid_tool_1/evidence',
    };
    expect((await deliver(dispute, false)).status).toBe(400);
    expect(outbound.evidence).toEqual([]);
    expect((await deliver({...dispute, dispute_id: 'dsp_paid_tool_2', checkout_id: 'chk_unknown'}, true)).status).toBe(200);
    expect(outbound.evidence).toEqual([]);
    expect((await deliver(dispute, true)).status).toBe(200);
    expect(outbound.evidence).toEqual([
      {
        rpc: 'submitDisputeEvidence',
        id: 'dsp_paid_tool_1',
        idempotencyKey: 'dispute.evidence_requested:dsp_paid_tool_1',
        contest: {
          summary: expect.stringContaining('for MSFT (summary) generated.'),
          evidence: {
            content: [{type: 'text', text: expect.stringContaining('for MSFT (summary) generated.')}],
            structuredContent: null,
          },
        },
      },
    ]);
    const committedAttestation = await verifyDeliveryAttestationJws(outbound.closes[0]!.deliveryAttestationJws!, merchantSig.publicKey);
    const submittedEvidence = (outbound.evidence[0] as {contest: {evidence: ProofEvidence}}).contest.evidence;
    expect(computeProofHash(submittedEvidence)).toBe(committedAttestation.proof_hash);

    await agent.close();
  });

  it('bills the usage tool `screen_tickers` per ticker on one session cart: the handler does not run before the approval, and the session stays open', async () => {
    const [merchantSig, walletIss, procSig] = await Promise.all([generateLaneKeyPair({kid: 'pt-sig-2'}), generateLaneKeyPair(), generateLaneKeyPair()]);
    const outbound = fakeLaneConnectApi({merchant: merchantSig, wallet: walletIss, processor: procSig});
    const srv = createPaidToolServer({
      resource: new URL(RESOURCE),
      clientId: 'mcpc_paid_tool',
      clientSecret: 'mcps_test_paid_tool',
      signingKeys: merchantSig,
      fetchImpl: outbound.fetchImpl,
      authenticateRequest: () => ({sub: BUYER_SUB, clientResource: AGENT_CLIENT}),
    });
    const agent = await makeClient(srv.fetch, 'agent');
    const screen = async (tickers: string[]) =>
      ((await agent.callTool({name: 'screen_tickers', arguments: {session_id: 's1', tickers}})) as {content: Array<{text: string}>}).content[0]!.text;

    const handoff = JSON.parse(await screen(['NVDA', 'AAPL']));
    expect(handoff).toMatchObject({status: HandoffStatus.PaymentRequired, tool: '', maximum_total_cents: 1000});
    expect(outbound.charges).toEqual([]);
    const cm = await verifyCartMandateJws(outbound.checkouts.get(handoff.checkout_id)!.cartMandateJws, merchantSig.publicKey);
    expect(cm.tool_call).toEqual({tool_name: '', args_hash: ''});

    const now = Math.floor(Date.now() / 1000);
    const mandate = await signSdJwtMandate({
      signingKey: walletIss,
      typ: 'ap2+payment+jwt',
      disclosures: [],
      payload: {
        vct: 'mandate.payment.open.1',
        iss: 'https://id.lane.xyz',
        sub: cm.sub,
        aud: PROCESSOR_CLIENT,
        jti: 'pm_screen_1',
        iat: now,
        exp: cm.exp,
        checkout_id: cm.checkout_id,
        environment: cm.environment,
        constraints: {
          'payment.budget': {max: cm.maximum_total_cents, currency: cm.currency},
          'payment.allowed_payees': {allowed: [RESOURCE]},
          'payment.reference': {conditional_transaction_id: cm.cart_hash},
        },
      },
    });
    const receipt = await signPaymentReceiptJws(procSig, {
      iss: PROCESSOR_CLIENT,
      aud: RESOURCE,
      iat: now,
      exp: now + 300,
      payment_mandate_id: 'pm_screen_1',
      payment_id: 'esc_screen_1',
      payment_status: {status: PaymentReceiptStatusValue.FundsHeld},
      payment_method_details: {environment: 'sandbox', cart_hash: cm.cart_hash},
    });
    const record = outbound.checkouts.get(handoff.checkout_id)!;
    record.bundle = {...record.bundle, status: CheckoutSessionStatus.Authorized, payment_mandate_jws: mandate, payment_receipt_jws: receipt};

    expect(await screen(['NVDA', 'AAPL'])).toBe('NVDA: momentum neutral\nAAPL: momentum neutral');
    expect(await screen(['MSFT'])).toBe('MSFT: momentum neutral');
    expect(outbound.charges).toEqual([25, 25, 25].map((amountCents) => ({checkoutId: handoff.checkout_id, lineItemId: 'screened-ticker', amountCents})));
    expect(outbound.closes).toEqual([]);
    await agent.close();
  });
});
