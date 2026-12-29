import {create} from '@bufbuild/protobuf';
import {timestampFromMs} from '@bufbuild/protobuf/wkt';
import {RefusalCode, type Actor} from '@getonlane/mcp-payments-proto/common/v1';
import {
  ApprovalRequiredSchema,
  BillingService,
  CheckoutService,
  CloseStatus,
  DisputeService,
  PaymentAuthorizedSchema,
  QuoteService,
  type EmitChargeRequest,
  type FreezeQuoteRequest,
  type LineItemInput,
} from '@getonlane/mcp-payments-proto/merchant/v1';
import {AttributionStatus, DisputeEvidenceStatus, ReversalStatus, SubscriptionStatus} from '@getonlane/mcp-payments-proto/processor/v1';
import {Checkout, authorizationToProto} from '../src/checkout/checkout.js';
import {authorizedFields, requiredFields} from '../src/checkout/handoff.js';
import {HandoffStatus} from '../src/definitions.js';
import {generateLaneKeyPair} from '../src/lib/crypto.js';
import {instantFromUnixSeconds, type Instant} from '../src/lib/instant.js';
import type {BuyerInfo} from '../src/lib/buyer-fields.js';
import {CheckoutSessionStatus, CheckoutState, buyerFieldCodec, instantToProto, type PeriodFrequency} from '../src/lib/proto.js';
import {definitionOf} from '../src/line-items/line-items.js';
import {BasePrice, FixedPrice, LINE_ITEM, computeRatedChargeBounds, lineItemFromWire, type LineItem} from '../src/line-items/prices.js';
import {CartMandate} from '../src/mandates/cart-mandate.js';
import {signJws} from '../src/mandates/mandate.js';
import {CHARGE_USAGE, ChargeReceipt, PaymentReceiptMandate} from '../src/mandates/receipts.js';
import {LANE_PROCESSOR, LANE_WALLET} from '../src/transport/providers.js';
import {laneMock} from './lane-mock.fixture.js';

const PROCESSOR = 'https://pay.getonlane.com/.well-known/lane-processor.json';
const PERIOD_DAYS: Record<PeriodFrequency, number> = {DAILY: 1, WEEKLY: 7, BIWEEKLY: 14, MONTHLY: 30, QUARTERLY: 91, ANNUALLY: 365};
const LANE_ISSUER = LANE_WALLET.keys!.issuer;
const HOSTED_ISSUER = LANE_PROCESSOR.processor!.hostedWallet!.issuer;

const acceptedWalletsOf = (req: FreezeQuoteRequest): string[] =>
  req.supportedPaymentMethods ? [...req.supportedPaymentMethods.wallets, ...(req.supportedPaymentMethods.hostedCard ? [HOSTED_ISSUER] : [])] : [LANE_ISSUER, HOSTED_ISSUER];

type HeldCharge = {
  readonly key: string;
  readonly lineItemId?: string;
  readonly amountCents: number;
  readonly units?: string;
  readonly proofHash?: string;
  readonly toolName?: string;
  readonly actor: string;
  readonly jws: string;
};

type HeldSubscription = {
  readonly key: string;
  readonly lineItemId: string;
  readonly periodCents: number;
  readonly paidThrough: Instant;
  readonly actor: string;
  status: 'active' | 'cancelled';
};

type HeldCheckout = {
  readonly checkoutId: string;
  readonly quoteId: string;
  readonly sub: string;
  readonly clientResource?: string;
  readonly cart: CartMandate;
  readonly cartJws: string;
  state: (typeof CheckoutState)[keyof typeof CheckoutState];
  paymentMandateJws?: string;
  paymentReceiptJws?: string;
  readonly charges: HeldCharge[];
  readonly subscriptions: HeldSubscription[];
  closed?: {orderId: string; proofHash?: string; actor: string};
  cancelled?: {reason?: string; actor: string};
  chargedTotalCents?: number;
  buyer?: BuyerInfo;
};

type HeldReversal = {readonly checkoutId: string; readonly idempotencyKey?: string; readonly reason?: string; readonly amountCents: number};

type HeldDisputeEvidence = {readonly disputeId: string; readonly summary: string; readonly canonicalJson: string | null};

const nowSec = () => Math.floor(Date.now() / 1000);
const refusal = (code: RefusalCode, message: string) => ({outcome: {case: 'refusal' as const, value: {code, message}}});
const actorOf = (actor: Actor | undefined): string => (actor?.type.case === 'caller' ? actor.type.value.sub : actor?.type.case === 'merchant' ? 'merchant' : '');

function lineOf(input: Pick<LineItemInput, 'itemRef' | 'quantity' | 'price' | 'extensions'>): LineItem {
  if (input.itemRef.case === undefined) throw new Error('the template processor needs an item or a line item id');
  const item = input.itemRef.case === 'item' ? definitionOf(input.itemRef.value) : {id: input.itemRef.value};
  const extensions = input.extensions ?? (input.itemRef.case === 'item' ? input.itemRef.value.extensions : undefined);
  return lineItemFromWire({
    id: item.id,
    version: item.version ?? 1,
    title: item.title ?? item.id,
    ...(item.description !== undefined ? {description: item.description} : {}),
    ...(extensions ? {extensions: extensions as LineItem['extensions']} : {}),
    quantity: input.quantity ?? 1,
    price: BasePrice.fromProto(input.price, 'price'),
  });
}

export async function templateProcessor(resource: URL) {
  const [merchantKey, walletKey, processorKey] = await Promise.all([generateLaneKeyPair(), generateLaneKeyPair(), generateLaneKeyPair()]);
  const checkouts = new Map<string, HeldCheckout>();
  const quotes = new Map<string, string>();
  const staged = new Map<string, LineItem[]>();
  const stagedKeys = new Set<string>();
  const freezes: FreezeQuoteRequest[] = [];
  const closes: {checkoutId: string; orderId: string; proofHash?: string}[] = [];
  const cancels: {checkoutId: string; reason?: string}[] = [];
  const reversals: HeldReversal[] = [];
  const disputeEvidence: HeldDisputeEvidence[] = [];
  const subscriptionCancels: {checkoutId: string; lineItemId: string; actor: string}[] = [];
  let seq = 0;

  const linesOf = (req: FreezeQuoteRequest, quoteKey: string): LineItem[] => {
    if (req.lines.case === 'stored') return staged.get(quoteKey) ?? [];
    if (req.lines.case !== 'inline') throw new Error('the template processor serves inline and stored lines only');
    return req.lines.value.lineItems.map(lineOf);
  };

  const quoteOf = (quoteId: string, quoteKey: string) => {
    const checkoutId = quotes.get(quoteKey);
    return {
      quoteId,
      currency: 'USD',
      lineItems: (staged.get(quoteKey) ?? []).map((l) => ({lineItem: LINE_ITEM.toProto(l)})),
      ...(checkoutId ? {checkoutId} : {}),
    };
  };

  const budgetOf = (held: HeldCheckout) => {
    const recorded = held.charges.reduce((sum, c) => sum + c.amountCents, 0) + held.subscriptions.reduce((sum, s) => sum + s.periodCents, 0);
    return {
      budgetCents: held.cart.maximum_total_cents,
      recordedCents: recorded,
      remainingCents: held.cart.maximum_total_cents - recorded,
      capturedCents: 0,
      expectedTotalCents: held.cart.expected_total_cents,
      expiresAt: instantFromUnixSeconds(held.cart.exp + 3600),
    };
  };

  const checkoutOf = (held: HeldCheckout) =>
    new Checkout({
      checkoutId: held.checkoutId,
      quoteId: held.quoteId,
      version: 1 + held.charges.length,
      state: held.state,
      updatedAt: instantFromUnixSeconds(nowSec()),
      cartMandateJws: held.cartJws,
      ...(held.closed && held.chargedTotalCents !== undefined
        ? {order: {orderId: held.closed.orderId, confirmationJws: 'confirmation', chargedTotalCents: held.chargedTotalCents}}
        : {}),
    });

  const owned = (held: HeldCheckout | undefined, actor: Actor | undefined) => {
    if (!held) return refusal(RefusalCode.NOT_FOUND, 'no such checkout');
    const who = actorOf(actor);
    return who === 'merchant' || who === held.sub ? null : refusal(RefusalCode.OWNER_MISMATCH, 'another caller owns the checkout');
  };

  const subscriptionOf = (s: HeldSubscription) => ({
    lineItemId: s.lineItemId,
    status: s.status === 'active' ? SubscriptionStatus.ACTIVE : SubscriptionStatus.CANCELLED,
    paidThrough: instantToProto(s.paidThrough, 'paid_through'),
  });

  const recurringLine = (held: HeldCheckout, lineItemId: string) => {
    const line = held.cart.line_items.find((l) => l.id === lineItemId);
    return line?.price.type === 'recurring' ? line.price : null;
  };

  const amountOf = (held: HeldCheckout, req: EmitChargeRequest): {cents: number; units?: string} | string => {
    const line = held.cart.line_items.find((l) => l.id === req.lineItemId);
    if (!line) return `no line ${String(req.lineItemId)}`;
    if (line.price.type === 'fixed') return req.amountCents === undefined && !req.usage ? {cents: line.price.amount_cents} : 'a fixed line takes no amount';
    if (line.price.type !== 'variable') return 'the template processor bills fixed and variable lines only';
    if (line.price.rate) {
      if (!req.usage || req.amountCents !== undefined) return 'a metered charge needs usage';
      const usage = CHARGE_USAGE.fromProto(req.usage);
      return {cents: computeRatedChargeBounds(usage.quantity, line.price.rate).defaultCents, units: usage.quantity};
    }
    const cents = req.amountCents === undefined ? NaN : Number(req.amountCents);
    if (!Number.isSafeInteger(cents) || cents < 1 || cents > line.price.open!.max_cents_per_charge) return `amount ${String(req.amountCents)} is outside 1..max_cents_per_charge`;
    return {cents};
  };

  const authorize = async (held: HeldCheckout, issuer: string) => {
    if (!(held.cart.accepted_wallets ?? []).includes(issuer)) throw new Error(`wallet_not_accepted: the cart does not accept ${issuer}`);
    const now = nowSec();
    const jti = `pm_${held.checkoutId}`;
    held.paymentMandateJws = await signJws(walletKey, {
      jwtType: 'mandate+sd-jwt',
      toJwtClaims: () => ({
        vct: 'mandate.payment.open.1',
        iss: issuer,
        sub: held.sub,
        aud: PROCESSOR,
        jti,
        iat: now,
        exp: now + 3600,
        checkout_id: held.checkoutId,
        environment: 'sandbox',
        constraints: {
          'payment.budget': {currency: 'USD', max: held.cart.maximum_total_cents},
          'payment.allowed_payees': {allowed: [resource.href]},
          'payment.reference': {conditional_transaction_id: held.cart.cart_hash},
        },
      }),
    });
    held.paymentReceiptJws = await signJws(
      processorKey,
      new PaymentReceiptMandate({
        iss: PROCESSOR,
        aud: resource.href,
        jti: `pr_${held.checkoutId}`,
        iat: now,
        exp: now + 3600,
        payment_mandate_id: jti,
        payment_id: `pay_${held.checkoutId}`,
        payment_status: {status: 'funds_held'},
        payment_method_details: {environment: 'sandbox', cart_hash: held.cart.cart_hash, checkout_id: held.checkoutId},
      }),
    );
    held.state = CheckoutState.Authorized;
  };

  const mock = laneMock((on) => {
    on.service(QuoteService, {
      freezeQuote: async (req) => {
        freezes.push(req);
        const sub = actorOf(req.actor);
        const quoteKey = `${sub}|${req.quoteId}`;
        const prior = checkouts.get(quotes.get(quoteKey) ?? '');
        const dead = prior && (prior.state === CheckoutState.Closed || prior.state === CheckoutState.Cancelled);
        if (prior && dead && !req.newCheckout) return refusal(RefusalCode.CHECKOUT_CLOSED, 'the checkout of this quote is closed');
        let held = prior && !dead ? prior : undefined;
        if (!held) {
          const lines = linesOf(req, quoteKey);
          const expected = lines.reduce((sum, l) => sum + l.price.expectedCents, 0);
          const checkoutId = `chk_template_${++seq}`;
          const now = nowSec();
          const claims = {
            iss: resource.href,
            sub,
            aud: PROCESSOR,
            jti: checkoutId,
            iat: now,
            exp: now + 900,
            checkout_id: checkoutId,
            cart_hash: `sha256:${'0'.repeat(64)}`,
            environment: 'sandbox',
            currency: 'USD',
            maximum_total_cents: req.maximumTotalCents === undefined ? expected : Number(req.maximumTotalCents),
            expected_total_cents: expected,
            line_items: lines,
            tool_call: {tool_name: req.toolBinding?.tool ?? '', args_hash: req.toolBinding?.argsHash ?? ''},
            accepted_processors: [PROCESSOR],
            accepted_wallets: acceptedWalletsOf(req),
            ...(req.requiredBuyerFields.length > 0
              ? {requested_buyer_fields: req.requiredBuyerFields.map((f) => buyerFieldCodec.fromProto(f, 'required_buyer_fields'))}
              : {}),
          } as const;
          const cart = new CartMandate({...claims, cart_hash: await new CartMandate(claims).computedCartHash()});
          const clientResource = req.actor?.type.case === 'caller' ? req.actor.type.value.clientResource : undefined;
          held = {
            checkoutId,
            quoteId: req.quoteId,
            sub,
            ...(clientResource ? {clientResource} : {}),
            cart,
            cartJws: await signJws(merchantKey, cart),
            state: CheckoutState.AwaitingApproval,
            charges: [],
            subscriptions: [],
          };
          checkouts.set(checkoutId, held);
          quotes.set(quoteKey, checkoutId);
        }
        return {
          outcome: {
            case: 'frozen' as const,
            value: {
              quoteId: req.quoteId,
              checkoutId: held.checkoutId,
              cartMandateJws: held.cartJws,
              cartHash: held.cart.cart_hash,
              lineItems: [],
              expectedTotalCents: BigInt(held.cart.expected_total_cents),
              maximumTotalCents: BigInt(held.cart.maximum_total_cents),
              expiresAt: instantToProto(instantFromUnixSeconds(held.cart.exp), 'expires_at'),
              duplicate: held === prior,
            },
          },
        };
      },
      getQuote: async (req) => ({outcome: {case: 'quote' as const, value: quoteOf(req.quoteId, `${req.caller?.sub ?? ''}|${req.quoteId}`)}}),
      addQuoteLine: async (req) => {
        const quoteKey = `${actorOf(req.actor)}|${req.quoteId}`;
        if (quotes.has(quoteKey)) return refusal(RefusalCode.QUOTE_FROZEN, 'the quote is frozen');
        const seen = req.idempotencyKey !== undefined ? `${quoteKey}|${req.idempotencyKey}` : undefined;
        if (seen && stagedKeys.has(seen)) return {outcome: {case: 'quote' as const, value: quoteOf(req.quoteId, quoteKey)}};
        if (seen) stagedKeys.add(seen);
        const line = lineOf(req);
        const lines = staged.get(quoteKey) ?? [];
        const at = lines.findIndex((l) => l.id === line.id);
        if (at < 0) lines.push(line);
        else {
          const prior = lines[at]!;
          const cents = (prior.price.type === 'fixed' ? prior.price.amount_cents : 0) + (line.price.type === 'fixed' ? line.price.amount_cents : 0);
          lines[at] = {...prior, quantity: prior.quantity + line.quantity, price: new FixedPrice({amount_cents: cents})} as LineItem;
        }
        staged.set(quoteKey, lines);
        return {outcome: {case: 'quote' as const, value: quoteOf(req.quoteId, quoteKey)}};
      },
      removeQuoteLine: async (req) => {
        const quoteKey = `${actorOf(req.actor)}|${req.quoteId}`;
        if (quotes.has(quoteKey)) return refusal(RefusalCode.QUOTE_FROZEN, 'the quote is frozen');
        const lines = staged.get(quoteKey) ?? [];
        const at = lines.findIndex((l) => l.id === req.lineItemId);
        if (at >= 0) {
          const line = lines[at]!;
          if (req.quantity === undefined || req.quantity >= line.quantity) lines.splice(at, 1);
          else {
            const quantity = line.quantity - req.quantity;
            const cents = line.price.type === 'fixed' ? Math.round((line.price.amount_cents * quantity) / line.quantity) : 0;
            lines[at] = {...line, quantity, price: new FixedPrice({amount_cents: cents})} as LineItem;
          }
        }
        staged.set(quoteKey, lines);
        return {outcome: {case: 'quote' as const, value: quoteOf(req.quoteId, quoteKey)}};
      },
    });

    on.service(CheckoutService, {
      openCheckout: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const refused = owned(held, req.actor);
        if (refused) return refused;
        if (held!.state === CheckoutState.Closed || held!.state === CheckoutState.Cancelled) return refusal(RefusalCode.CHECKOUT_CLOSED, 'the checkout is closed');
        if (held!.state === CheckoutState.Authorized) {
          return {
            outcome: {
              case: 'authorized' as const,
              value: create(
                PaymentAuthorizedSchema,
                authorizedFields({
                  checkout: checkoutOf(held!),
                  session: {
                    checkout_id: held!.checkoutId,
                    status: CheckoutSessionStatus.Authorized,
                    amount_cents: held!.cart.maximum_total_cents,
                    currency: 'USD',
                    charge_count: held!.charges.length,
                    payment_mandate_jws: held!.paymentMandateJws!,
                    payment_receipt_jws: held!.paymentReceiptJws!,
                  },
                  lineItems: held!.cart.line_items,
                  buyer: held!.buyer ?? null,
                  authorization: budgetOf(held!),
                }),
              ),
            },
          };
        }
        const checkoutUrl = `https://pay.getonlane.com/checkouts/${held!.checkoutId}.cap`;
        return {
          outcome: {
            case: 'approvalRequired' as const,
            value: create(
              ApprovalRequiredSchema,
              requiredFields({
                status: HandoffStatus.PaymentRequired,
                merchant_mcp_url: resource.href,
                checkout_id: held!.checkoutId,
                tool: req.toolBinding?.tool ?? '',
                maximum_total_cents: held!.cart.maximum_total_cents,
                expected_total_cents: held!.cart.expected_total_cents,
                currency: 'USD',
                line_items: held!.cart.line_items,
                accepted_processors: [{processor_client_id: PROCESSOR, name: 'Lane Pay'}],
                checkout_url: checkoutUrl,
                wallets: [
                  ...(held!.cart.accepted_wallets?.includes(LANE_ISSUER) ? [{wallet_id: 'lane', name: 'Lane Wallet', checkout_url: checkoutUrl, tool: LANE_WALLET.wallet!.approvalMcpTool}] : []),
                  ...(held!.cart.accepted_wallets?.includes(HOSTED_ISSUER)
                    ? [{wallet_id: 'hosted', name: 'Hosted Card Checkout', checkout_url: checkoutUrl, approval_url: `${LANE_PROCESSOR.processor!.hostedCheckoutUrl}?checkout_id=${held!.checkoutId}`}]
                    : []),
                ],
                next_step: 'Ask the user to approve payment and retry.',
              }),
            ),
          },
        };
      },
      getCheckout: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const who = actorOf(req.actor);
        const visible = held && (who === 'merchant' || who === held.sub) ? held : undefined;
        return {outcome: {case: 'read' as const, value: visible ? {checkout: checkoutOf(visible).toProto()} : {}}};
      },
      closeCheckout: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const refused = owned(held, req.actor);
        if (refused) return refused;
        if (held!.closed && held!.closed.orderId !== req.orderId) return refusal(RefusalCode.CHECKOUT_CLOSED, 'the checkout is closed with another order');
        if (!held!.closed && held!.state !== CheckoutState.Authorized) return refusal(RefusalCode.CHECKOUT_NOT_APPROVED, 'the checkout is not authorized');
        if (!held!.closed) closes.push({checkoutId: held!.checkoutId, orderId: req.orderId, ...(req.proofHash ? {proofHash: req.proofHash} : {})});
        held!.closed ??= {orderId: req.orderId, ...(req.proofHash ? {proofHash: req.proofHash} : {}), actor: actorOf(req.actor)};
        held!.state = CheckoutState.Closed;
        return {
          outcome: {
            case: 'closed' as const,
            value: {
              checkout: checkoutOf(held!).toProto(),
              status: held!.closed.proofHash ? CloseStatus.DELIVERED : CloseStatus.CLOSED,
              orderId: held!.closed.orderId,
              checkoutId: held!.checkoutId,
              cartHash: held!.cart.cart_hash,
              paymentMandateId: `pm_${held!.checkoutId}`,
              confirmedAt: instantToProto(instantFromUnixSeconds(nowSec()), 'confirmed_at'),
              ...(held!.closed.proofHash ? {proofHash: held!.closed.proofHash} : {}),
            },
          },
        };
      },
      cancelCheckout: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const refused = owned(held, req.actor);
        if (refused) return refused;
        if (held!.state === CheckoutState.Closed) return refusal(RefusalCode.CHECKOUT_CLOSED, 'the checkout is closed');
        if (!held!.cancelled) cancels.push({checkoutId: held!.checkoutId, ...(req.reason ? {reason: req.reason} : {})});
        held!.cancelled ??= {...(req.reason ? {reason: req.reason} : {}), actor: actorOf(req.actor)};
        held!.state = CheckoutState.Cancelled;
        return {outcome: {case: 'cancelled' as const, value: {checkout: checkoutOf(held!).toProto(), checkoutId: held!.checkoutId, ...(req.reason ? {reason: req.reason} : {})}}};
      },
      reverseCheckout: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const refused = owned(held, req.actor);
        if (refused) return refused;
        if (held!.state !== CheckoutState.Closed) return refusal(RefusalCode.CHECKOUT_NOT_APPROVED, 'only a closed checkout reverses');
        const repeat = reversals.find((r) => r.checkoutId === req.checkoutId && r.idempotencyKey === req.idempotencyKey);
        const billed = held!.charges.reduce((sum, c) => sum + c.amountCents, 0);
        const amountCents = repeat?.amountCents ?? (req.amountCents === undefined ? billed : Number(req.amountCents));
        if (!repeat) {
          reversals.push({
            checkoutId: req.checkoutId,
            ...(req.idempotencyKey !== undefined ? {idempotencyKey: req.idempotencyKey} : {}),
            ...(req.reason !== undefined ? {reason: req.reason} : {}),
            amountCents,
          });
        }
        return {
          outcome: {
            case: 'reversed' as const,
            value: {
              reversalId: `rev_${held!.checkoutId}`,
              checkoutId: held!.checkoutId,
              orderId: held!.closed?.orderId ?? `ord_${held!.checkoutId}`,
              status: ReversalStatus.REVERSED,
              reversedAmountCents: BigInt(amountCents),
              paymentId: `pay_${held!.checkoutId}`,
              ...(req.reason !== undefined ? {reason: req.reason} : {}),
              reversedAt: timestampFromMs(Date.now()),
              duplicate: Boolean(repeat),
              checkout: checkoutOf(held!).toProto(),
            },
          },
        };
      },
    });

    on.service(DisputeService, {
      submitDisputeEvidence: async (req) => {
        disputeEvidence.push({
          disputeId: req.disputeId,
          summary: req.summary,
          canonicalJson: req.evidence?.content.case === 'canonicalJson' ? req.evidence.content.value : null,
        });
        return {
          outcome: {
            case: 'receipt' as const,
            value: {disputeId: req.disputeId, status: DisputeEvidenceStatus.SUBMITTED, attributionStatus: AttributionStatus.VERIFIED, receivedAt: timestampFromMs(Date.now())},
          },
        };
      },
    });

    on.service(BillingService, {
      emitCharge: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const refused = owned(held, req.actor);
        if (refused) return refused;
        const key = req.idempotencyKey ?? '';
        const repeat = held!.charges.find((c) => c.key === key);
        if (repeat) {
          return {outcome: {case: 'recorded' as const, value: {duplicate: true, chargeReceipt: ChargeReceipt.fromJws(repeat.jws).toProto(), authorization: authorizationToProto(budgetOf(held!))}}};
        }
        if (held!.state !== CheckoutState.Authorized) return refusal(RefusalCode.CHECKOUT_NOT_APPROVED, `the checkout is ${held!.state}`);
        const amount = amountOf(held!, req);
        if (typeof amount === 'string') return refusal(RefusalCode.CHARGE_INVALID, amount);
        if (amount.cents > budgetOf(held!).remainingCents) return refusal(RefusalCode.CHARGE_INVALID, 'the charge is over the budget');
        const receipt = new ChargeReceipt({
          iss: resource.href,
          jti: `rcp_${held!.checkoutId}_${held!.charges.length + 1}`,
          iat: nowSec(),
          checkout_id: held!.checkoutId,
          payment_mandate_id: `pm_${held!.checkoutId}`,
          idempotency_key: key,
          ...(req.lineItemId !== undefined ? {line_item_id: req.lineItemId} : {}),
          amount_cents: amount.cents,
          ...(req.usage ? {usage: CHARGE_USAGE.fromProto(req.usage)} : {}),
          ...(req.reason ? {reason: req.reason} : {}),
          ...(req.proofHash ? {proof_hash: req.proofHash} : {}),
        });
        const jws = await signJws(merchantKey, receipt);
        held!.charges.push({
          key,
          ...(req.lineItemId !== undefined ? {lineItemId: req.lineItemId} : {}),
          amountCents: amount.cents,
          ...(amount.units !== undefined ? {units: amount.units} : {}),
          ...(req.proofHash ? {proofHash: req.proofHash} : {}),
          ...(req.toolName ? {toolName: req.toolName} : {}),
          actor: actorOf(req.actor),
          jws,
        });
        return {
          outcome: {
            case: 'recorded' as const,
            value: {
              duplicate: false,
              chargeReceipt: ChargeReceipt.fromJws(jws).toProto(),
              authorization: authorizationToProto(budgetOf(held!)),
            },
          },
        };
      },
      emitSubscription: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const refused = owned(held, req.actor);
        if (refused) return refused;
        if (held!.state === CheckoutState.AwaitingApproval) return refusal(RefusalCode.CHECKOUT_NOT_APPROVED, 'the checkout is not authorized');
        if (held!.state !== CheckoutState.Authorized) return refusal(RefusalCode.CHECKOUT_CLOSED, `the checkout is ${held!.state}`);
        const line = recurringLine(held!, req.lineItemId);
        if (!line) return refusal(RefusalCode.CHARGE_INVALID, `line item "${req.lineItemId}" is not a recurring line`);
        const key = req.idempotencyKey ?? '';
        const repeat = held!.subscriptions.find((s) => s.lineItemId === req.lineItemId && s.key === key);
        if (!repeat && line.amount_cents > budgetOf(held!).remainingCents) return refusal(RefusalCode.CHARGE_INVALID, 'the first period is over the budget');
        const started = repeat ?? {
          key,
          lineItemId: req.lineItemId,
          periodCents: line.amount_cents,
          paidThrough: instantFromUnixSeconds(nowSec() + PERIOD_DAYS[line.frequency] * 86_400),
          actor: actorOf(req.actor),
          status: 'active' as const,
        };
        if (!repeat) held!.subscriptions.push(started);
        return {
          outcome: {
            case: 'recorded' as const,
            value: {duplicate: Boolean(repeat), subscription: subscriptionOf(started), authorization: authorizationToProto(budgetOf(held!))},
          },
        };
      },
      cancelSubscription: async (req) => {
        const held = checkouts.get(req.checkoutId);
        const refused = owned(held, req.actor);
        if (refused) return refused;
        if (!recurringLine(held!, req.lineItemId)) return refusal(RefusalCode.CHARGE_INVALID, `line item "${req.lineItemId}" is not a recurring line`);
        const sub = held!.subscriptions.find((s) => s.lineItemId === req.lineItemId && s.status === 'active');
        if (sub) {
          sub.status = 'cancelled';
          subscriptionCancels.push({checkoutId: req.checkoutId, lineItemId: req.lineItemId, actor: actorOf(req.actor)});
        }
        return {outcome: {case: 'cancelled' as const, value: {checkoutId: req.checkoutId, lineItemId: req.lineItemId}}};
      },
    });
  });

  return {
    fetchImpl: mock.fetch,
    checkouts,
    freezes,
    closes,
    cancels,
    reversals,
    disputeEvidence,
    subscriptionCancels,
    approve: async (checkoutId: string, buyer?: BuyerInfo, issuer: string = LANE_ISSUER) => {
      const held = checkouts.get(checkoutId);
      if (!held) throw new Error(`unknown checkout ${checkoutId}`);
      await authorize(held, issuer);
      if (buyer) held.buyer = buyer;
    },
    only: (): HeldCheckout => {
      if (checkouts.size !== 1) throw new Error(`expected one checkout, found ${checkouts.size}`);
      return [...checkouts.values()][0]!;
    },
  };
}
