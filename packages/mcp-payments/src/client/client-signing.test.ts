import {create} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments} from '../index.js';
import {FixedPrice} from '../line-items/prices.js';
import {generateLaneKeyPair, type SignerConfig} from '../signing.js';
import {verifyChargeReceiptJws} from '../ap2.js';
import {HandoffStatus, RecordStatus} from '../definitions.js';
import {verifyCartMandateJws} from '../mandates/cart-mandate.js';
import {verifyDeliveryAttestationJws, verifyOrderConfirmationJws} from '../mandates/receipts.js';
import {ApprovalRequiredSchema, BillingService, CheckoutService, CloseStatus, QuoteService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {SigningRequiredSchema, type SignedMandate as ProtoSignedMandate} from '@getonlane/mcp-payments-proto/common/v1';
import {CartMandate, computeCartHash} from '../mandates/cart-mandate.js';
import {ChargeReceipt, DeliveryAttestationMandate, OrderConfirmationMandate} from '../mandates/receipts.js';
import {requiredFields} from '../checkout/handoff.js';
import {instantFromUnixSeconds} from '../lib/instant.js';
import {stableJson} from '../lib/json.js';
import {CheckoutState, instantToProto, mandateKindCodec, type SignableMandateKind} from '../lib/proto.js';
import {laneMock, type LaneMockRegistrar} from '../../fixtures/lane-mock.fixture.js';
import {failureOf, handoffOf} from '../../fixtures/not-admitted.fixture.js';

const signingRequired = (checkoutId: string, mandates: readonly {kind: SignableMandateKind; jwtType: string; claims: Readonly<Record<string, unknown>>}[]) =>
  create(SigningRequiredSchema, {
    checkoutId,
    mandates: mandates.map((m) => ({kind: mandateKindCodec.toProto(m.kind), jwtType: m.jwtType, canonicalClaimsJson: new TextEncoder().encode(stableJson(m.claims))})),
  });

const readSigned = (list: readonly ProtoSignedMandate[]) =>
  list.map((m) => ({kind: mandateKindCodec.fromProto(m.kind, 'signed_mandate.kind'), jws: m.jws}));

const RESOURCE = new URL('https://shop.signing.example/mcp');
const CALLER = {sub: 'buyer_sig_1', clientResource: 'https://agent.example/client'};
const PROCESSOR = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const NOW = Math.floor(Date.now() / 1000);

async function makeSignerHook(keyPair: Awaited<ReturnType<typeof generateLaneKeyPair>>): Promise<{
  signer: SignerConfig;
  calls: Uint8Array[];
}> {
  const calls: Uint8Array[] = [];
  return {
    calls,
    signer: {
      kid: keyPair.kid,
      alg: 'ES256',
      signingJwksUri: new URL('https://shop.signing.example/.well-known/lane-sig-jwks.json'),
      async sign(signingInput: Uint8Array): Promise<Uint8Array> {
        calls.push(signingInput);
        const sig = await crypto.subtle.sign(
          {name: 'ECDSA', hash: 'SHA-256'},
          keyPair.privateKey as CryptoKey,
          signingInput as Uint8Array<ArrayBuffer>,
        );
        return new Uint8Array(sig);
      },
    },
  };
}

function buildMockSigningServer(publicKey: Awaited<ReturnType<typeof generateLaneKeyPair>>['publicKey']) {
  const receivedJws: Record<string, string[]> = {
    cart: [],
    charge_receipt: [],
    order_confirmation: [],
    delivery_attestation: [],
  };
  let lastCartJws = '';

  const routes = (router: LaneMockRegistrar) => {
    router.service(QuoteService, {
      freezeQuote: async (req) => {
        expect(req.clientSigning).toBe(true);
        const signed = readSigned(req.signedMandates);
        const cart = signed.find((m) => m.kind === 'cart');
        const sub = req.actor?.type.case === 'caller' ? req.actor.type.value.sub : '';
        const lineItems = [{id: 'p_1', version: 1, title: 'Widget', quantity: 1, price: new FixedPrice({amount_cents: 500})}];
        const toolCall = {tool_name: req.toolBinding?.tool ?? '', args_hash: req.toolBinding?.argsHash ?? ''};
        const cartHash = await computeCartHash({
          resource: RESOURCE.href,
          checkoutId: 'chk_sig_1',
          sessionOwner: sub,
          environment: 'sandbox',
          lineItems,
          maximumTotalCents: 500,
          toolCall,
          acceptedProcessors: [PROCESSOR],
        });
        if (!cart) {
          const unsigned = new CartMandate({
            iss: RESOURCE.href,
            sub,
            aud: PROCESSOR,
            jti: 'chk_sig_1',
            iat: NOW,
            exp: NOW + 900,
            checkout_id: 'chk_sig_1',
            cart_hash: cartHash,
            environment: 'sandbox',
            currency: 'USD',
            maximum_total_cents: 500,
            line_items: lineItems,
            tool_call: toolCall,
            accepted_processors: [PROCESSOR],
          });
          return {
            outcome: {
              case: 'signingRequired' as const,
              value: signingRequired('chk_sig_1', [{kind: 'cart', jwtType: unsigned.jwtType, claims: unsigned.toJwtClaims()}]),
            },
          };
        }
        const verified = await verifyCartMandateJws(cart.jws, publicKey);
        receivedJws.cart!.push(cart.jws);
        lastCartJws = cart.jws;
        return {
          outcome: {
            case: 'frozen' as const,
            value: {
              quoteId: req.quoteId,
              checkoutId: verified.checkout_id,
              cartMandateJws: cart.jws,
              cartHash,
              lineItems: [],
              expectedTotalCents: 500n,
              maximumTotalCents: 500n,
              expiresAt: instantToProto(instantFromUnixSeconds(NOW + 900), 'expires_at'),
              duplicate: false,
            },
          },
        };
      },
    });
    router.service(CheckoutService, {
      openCheckout: async (req) => {
        const verified = await verifyCartMandateJws(lastCartJws, publicKey);
        return {
          outcome: {
            case: 'approvalRequired' as const,
            value: create(
              ApprovalRequiredSchema,
              requiredFields({
                status: HandoffStatus.PaymentRequired,
                merchant_mcp_url: RESOURCE.href,
                checkout_id: req.checkoutId,
                tool: req.toolBinding?.tool ?? '',
                maximum_total_cents: verified.maximum_total_cents,
                expected_total_cents: verified.expected_total_cents,
                currency: verified.currency,
                line_items: verified.line_items,
                accepted_processors: [{processor_client_id: PROCESSOR, name: 'Lane Pay'}],
                checkout_url: 'https://pay.getonlane.com/checkouts/chk.cap',
                wallets: [{wallet_id: 'lane', name: 'Lane Wallet', checkout_url: 'https://pay.getonlane.com/checkouts/chk.cap', tool: 'lane_wallet.approve_checkout'}],
                next_step: 'Approve payment.',
              }),
            ),
          },
        };
      },

      closeCheckout: async (req) => {
        expect(req.clientSigning).toBe(true);
        const signed = readSigned(req.signedMandates);
        const order = signed.find((m) => m.kind === 'order_confirmation');
        const delivery = signed.find((m) => m.kind === 'delivery_attestation');
        const cartHash = lastCartJws ? CartMandate.fromJws(lastCartJws).cart_hash : 'sha256:' + 'a'.repeat(64);
        if (!order) {
          const unsignedOrder = new OrderConfirmationMandate({
            iss: RESOURCE.href,
            sub: CALLER.sub,
            aud: PROCESSOR,
            jti: 'ord_chk_sig_1',
            iat: NOW + 10,
            exp: NOW + 910,
            order_id: req.orderId,
            checkout_id: req.checkoutId,
            cart_hash: cartHash,
            payment_mandate_id: 'pm_1',
            ...(req.proofHash ? {proof_hash: req.proofHash} : {}),
          });
          const mandates: {kind: 'order_confirmation' | 'delivery_attestation'; jwtType: string; claims: Readonly<Record<string, unknown>>}[] = [
            {kind: 'order_confirmation', jwtType: unsignedOrder.jwtType, claims: unsignedOrder.toJwtClaims()},
          ];
          if (req.proofHash) {
            const unsignedDelivery = new DeliveryAttestationMandate({
              iss: RESOURCE.href,
              sub: CALLER.sub,
              aud: PROCESSOR,
              jti: 'dlv_chk_sig_1',
              iat: NOW + 10,
              exp: NOW + 910,
              order_id: req.orderId,
              checkout_id: req.checkoutId,
              cart_hash: cartHash,
              proof_hash: req.proofHash,
            });
            mandates.push({kind: 'delivery_attestation', jwtType: unsignedDelivery.jwtType, claims: unsignedDelivery.toJwtClaims()});
          }
          return {outcome: {case: 'signingRequired' as const, value: signingRequired(req.checkoutId, mandates)}};
        }
        await verifyOrderConfirmationJws(order.jws, publicKey);
        receivedJws.order_confirmation!.push(order.jws);
        if (delivery) {
          await verifyDeliveryAttestationJws(delivery.jws, publicKey);
          receivedJws.delivery_attestation!.push(delivery.jws);
        }
        const instant = instantFromUnixSeconds(NOW + 10);
        return {
          outcome: {
            case: 'closed' as const,
            value: {
              checkout: {
                checkoutId: req.checkoutId,
                version: 3,
                state: 3,
                updatedAt: instantToProto(instant, 'updated_at'),
                cartMandateJws: lastCartJws,
                orderId: req.orderId,
                ...(delivery ? {delivery: {attestationJws: delivery.jws}} : {}),
              },
              status: req.proofHash ? CloseStatus.DELIVERED : CloseStatus.CLOSED,
              orderId: req.orderId,
              checkoutId: req.checkoutId,
              cartHash,
              paymentMandateId: 'pm_1',
              confirmedAt: instantToProto(instant, 'confirmed_at'),
              ...(req.proofHash ? {proofHash: req.proofHash} : {}),
            },
          },
        };
      },

      updateCheckoutReceipt: async (req) => {
        expect(req.clientSigning).toBe(true);
        const signed = readSigned(req.signedMandates);
        const delivery = signed.find((m) => m.kind === 'delivery_attestation');
        const cartHash = 'sha256:' + 'a'.repeat(64);
        if (!delivery) {
          const unsignedDelivery = new DeliveryAttestationMandate({
            iss: RESOURCE.href,
            sub: CALLER.sub,
            aud: PROCESSOR,
            jti: 'dlv_update_1',
            iat: NOW + 20,
            exp: NOW + 920,
            order_id: 'ord_1',
            checkout_id: req.checkoutId,
            cart_hash: cartHash,
            proof_hash: req.proofHash,
          });
          return {
            outcome: {
              case: 'signingRequired' as const,
              value: signingRequired(req.checkoutId, [{kind: 'delivery_attestation', jwtType: unsignedDelivery.jwtType, claims: unsignedDelivery.toJwtClaims()}]),
            },
          };
        }
        await verifyDeliveryAttestationJws(delivery.jws, publicKey);
        receivedJws.delivery_attestation!.push(delivery.jws);
        return {
          outcome: {
            case: 'delivered' as const,
            value: {
              orderId: 'ord_1',
              checkoutId: req.checkoutId,
              cartHash,
              deliveredAt: instantToProto(instantFromUnixSeconds(NOW + 20), 'delivered_at'),
              proofHash: req.proofHash,
              deliveryAttestationJws: delivery.jws,
            },
          },
        };
      },
    });

    router.service(BillingService, {
      emitCharge: async (req) => {
        expect(req.clientSigning).toBe(true);
        const signed = readSigned(req.signedMandates);
        const receipt = signed.find((m) => m.kind === 'charge_receipt');
        if (!receipt) {
          const unsigned = new ChargeReceipt({
            iss: RESOURCE.href,
            jti: `rcp_${req.idempotencyKey ?? 'k'}`,
            iat: NOW + 5,
            checkout_id: req.checkoutId,
            payment_mandate_id: 'pm_1',
            ...(req.lineItemId !== undefined ? {line_item_id: req.lineItemId} : {}),
            amount_cents: Number(req.amountCents ?? 100n),
            idempotency_key: req.idempotencyKey ?? 'k',
          });
          return {
            outcome: {
              case: 'signingRequired' as const,
              value: signingRequired(req.checkoutId, [{kind: 'charge_receipt', jwtType: unsigned.jwtType, claims: unsigned.toJwtClaims()}]),
            },
          };
        }
        const verified = await verifyChargeReceiptJws(receipt.jws, publicKey);
        receivedJws.charge_receipt!.push(receipt.jws);
        return {
          outcome: {
            case: 'recorded' as const,
            value: {chargeReceipt: verified.toProto(), duplicate: false},
          },
        };
      },

      emitCharges: async (req) => {
        const results = await Promise.all(
          req.charges.map(async (item) => {
            expect(item.clientSigning).toBe(true);
            const signed = readSigned(item.signedMandates);
            const receipt = signed.find((m) => m.kind === 'charge_receipt');
            if (!receipt) {
              const unsigned = new ChargeReceipt({
                iss: RESOURCE.href,
                jti: `rcp_${item.idempotencyKey}`,
                iat: NOW + 6,
                checkout_id: item.checkoutId,
                payment_mandate_id: 'pm_1',
                ...(item.lineItemId !== undefined ? {line_item_id: item.lineItemId} : {}),
                amount_cents: Number(item.amountCents ?? 100n),
                idempotency_key: item.idempotencyKey,
              });
              return {
                outcome: {
                  case: 'signingRequired' as const,
                  value: signingRequired(item.checkoutId, [{kind: 'charge_receipt', jwtType: unsigned.jwtType, claims: unsigned.toJwtClaims()}]),
                },
              };
            }
            const verified = await verifyChargeReceiptJws(receipt.jws, publicKey);
            receivedJws.charge_receipt!.push(receipt.jws);
            return {
              outcome: {
                case: 'recorded' as const,
                value: {chargeReceipt: verified.toProto(), duplicate: false},
              },
            };
          }),
        );
        return {outcome: {case: 'results' as const, value: {results}}};
      },
    });
  };

  return {receivedJws, server: laneMock(routes)};
}

describe('thin client SigningRequired flow over Connect', () => {
  it.each(['signingKeys', 'signer'] as const)(
    'completes Prepare -> Sign -> Submit across freezeQuote, emitCharge, emitCharges, closeCheckout, and updateCheckoutReceipt with %s, and a hook signs seven mandates: one cart, three charge receipts, one order confirmation and two delivery attestations',
    async (mode) => {
      const merchantKey = await generateLaneKeyPair({kid: `k_${mode}`});
      const hook = mode === 'signer' ? await makeSignerHook(merchantKey) : null;
      const {receivedJws, server} = buildMockSigningServer(merchantKey.publicKey);

      const lane = createLanePayments({
        clientId: 'mcpc_client_signing', clientSecret: 'mcps_test_client_signing',
        resource: RESOURCE,
        ...(mode === 'signingKeys' ? {signingKeys: merchantKey} : {signer: hook!.signer}),
        fetchImpl: server.fetch,
      });

      expect(lane.capability().signing_mode).toBe('self_managed');
      const actor = lane.as(CALLER);

      const quote = actor.quote('sess_sig_1');
      const frozen = await quote.freeze({
        tool: 'buy_widget',
        args: {sku: 'w1'},
        lineItemId: 'p_1',
        price: new FixedPrice({amount_cents: 500}),
      });
      expect(frozen.checkoutId).toBe('chk_sig_1');
      const pay = await handoffOf(quote.checkout());
      expect(pay.handoff.checkout_id).toBe('chk_sig_1');
      expect(receivedJws.cart).toHaveLength(1);

      const chg = await actor.emitCharge({
        checkoutId: 'chk_sig_1',
        lineItemId: 'p_1',
        amountCents: 250,
        idempotencyKey: 'k_single',
      });
      expect(chg.status).toBe(RecordStatus.Recorded);
      if (chg.status !== RecordStatus.Recorded || chg.kind !== 'charge') throw new Error('expected recorded charge');
      expect(chg.receipt.amount_cents).toBe(250);

      const batch = await actor.emitCharges([
        {checkoutId: 'chk_sig_1', lineItemId: 'p_1', amountCents: 100, idempotencyKey: 'k_b1'},
        {checkoutId: 'chk_sig_1', lineItemId: 'p_1', amountCents: 150, idempotencyKey: 'k_b2'},
      ]);
      expect(
        batch.map((r) => (r.status === RecordStatus.Recorded && r.kind === 'charge' ? r.receipt.amount_cents : null)),
      ).toEqual([100, 150]);
      expect(receivedJws.charge_receipt).toHaveLength(3);

      const closed = await actor.close({
        checkoutId: 'chk_sig_1',
        orderId: 'ord_1',
        proofHash: await computeProofHash('delivered-1'),
      });
      expect(closed.ok).toBe(true);
      if (!closed.ok) throw new Error('expected closed');
      expect(closed.checkout.state).toBe(CheckoutState.Closed);
      expect(receivedJws.order_confirmation).toHaveLength(1);
      expect(receivedJws.delivery_attestation).toHaveLength(1);

      const updated = await actor.updateReceipt({
        checkoutId: 'chk_sig_1',
        proofHash: await computeProofHash('delivered-2'),
      });
      expect(updated.payload.order_id).toBe('ord_1');
      expect(receivedJws.delivery_attestation).toHaveLength(2);

      if (hook) {
        expect(hook.calls).toHaveLength(7);
      }
    },
  );

  it('throws 502 if a server returns signing_required when clientSigning is disabled (managed mode)', async () => {
    const server = laneMock((router) => {
      router.service(QuoteService, {
        freezeQuote: async (req) => {
          expect(req.clientSigning).toBeFalsy();
          return {
            outcome: {
              case: 'signingRequired' as const,
              value: signingRequired('chk_bad', [{kind: 'cart', jwtType: 'ap2+cart+jwt', claims: {iss: RESOURCE.href}}]),
            },
          };
        },
      });
    });

    const lane = createLanePayments({
      clientId: 'mcpc_managed', clientSecret: 'mcps_test_managed',
      resource: RESOURCE,
      fetchImpl: server.fetch,
    });
    await expect(
      lane.as(CALLER).quote('sess_bad').freeze({
        tool: 'buy_widget',
        args: {},
        lineItemId: 'p_1',
        price: new FixedPrice({amount_cents: 500}),
      }),
    ).rejects.toThrow(/unexpected signing_required/);
  });

  it('sends the configured merchant resource on FreezeQuote when options.resource is omitted', async () => {
    const seen: (string | undefined)[] = [];
    const server = laneMock((router) => {
      router.service(QuoteService, {
        freezeQuote: async (req) => {
          seen.push(req.resource);
          return {outcome: {case: 'refusal' as const, value: {code: 1, message: 'stop'}}};
        },
      });
    });

    const lane = createLanePayments({
      clientId: 'mcpc_res', clientSecret: 'mcps_test_res',
      resource: RESOURCE,
      fetchImpl: server.fetch,
    });
    await failureOf(lane.as(CALLER).quote('c1').freeze({tool: 'buy', args: {}, lineItemId: 'p_1', price: new FixedPrice({amount_cents: 500})}));
    await failureOf(lane.as(CALLER).quote('c2').freeze());
    expect(seen).toEqual([RESOURCE.href, RESOURCE.href]);
  });
});
