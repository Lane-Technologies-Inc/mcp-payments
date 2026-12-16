/**
 * @file `runWalletConformance`: the suite gives a wallet under test the `checkout_url` of a checkout, plays the buyer
 * through the wallet, and judges what the wallet sends over `mcp_payments.wallet.v1.CheckoutService` and how it answers
 * `checkout.reauthorization_requested`. In process it runs the processor itself over Connect router transports; in a
 * live run the checkouts live on a processor that a merchant built with `createLanePayments` reaches.
 */

import {randomBytes, randomUUID} from 'node:crypto';
import {create, toJson, type JsonObject} from '@bufbuild/protobuf';
import {timestampFromMs} from '@bufbuild/protobuf/wkt';
import {Code, ConnectError, createClient, createRouterTransport, type ServiceImpl} from '@connectrpc/connect';
import {createConnectTransport} from '@connectrpc/connect-web';
import type {DeclineRequest, SubmitApprovalRequest} from '@getonlane/mcp-payments-proto/wallet/v1';
import {jwtVerify, type JWTVerifyGetKey} from 'jose';
import {createLanePayments} from '../client/create-lane-payments.js';
import {PaymentNotAdmitted, type PaidCheckout, type Quote} from '../client/quote.js';
import {CURRENCY} from '../definitions.js';
import {generateLaneKeyPair, resolveVerifierKey, type LaneKeyPair} from '../lib/crypto.js';
import {FixedPrice, price} from '../line-items/prices.js';
import {CartMandate} from '../mandates/cart-mandate.js';
import {signJws} from '../mandates/mandate.js';
import {RefusalCode, ReauthorizationRequestedEventSchema, WalletCheckoutService, WalletCheckoutStatus} from '../transport/services.js';
import {CheckFailed, CheckUnsupported, expectThat, payloadOf, summarizeChecks} from './harness.js';
import type {ConformanceCheck, ConformanceReport, LiveWalletProcessor, WalletConformanceOptions, WalletEnvironment, WalletUnderTest} from './specs.js';
import {DECLINE_JWT_TYPE, PAYMENT_MANDATE_JWT_TYPE, answersNotFound} from './wallet-actor.js';
import {newWebhookSecret, signedWebhookHeaders} from './webhook-receiver.js';

/** One `SubmitApproval` that the processor took: the top-up it answers and what does not verify in its mandate. */
type Submission = {reauthorizationId?: string; problems: readonly string[]};

/** One checkout of the in-process processor: its cart, its state, its live mandate and top-up, and the RPCs the wallet called. */
type Held = {
  readonly id: string;
  readonly url: string;
  readonly cart: CartMandate;
  readonly cartJws: string;
  readonly tampered: boolean;
  status: 'awaiting' | 'authorized' | 'declined';
  live?: {jti: string; budgetCents: number};
  topUp?: {reauthorizationId: string; requestedBudgetCents: number};
  readonly log: ('get' | 'submit' | 'decline')[];
  readonly submissions: Submission[];
  declineProblem?: string;
};

const ORIGIN = 'https://processor.conformance.invalid';
const PROCESSOR = `${ORIGIN}/processor`;
const FORGED_HASH = `sha256:${'f'.repeat(64)}`;
const MERCHANT = 'https://merchant.conformance.invalid/mcp';
const VAULTED = {cardId: 'card_conformance', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030};
const TOP_UP_CENTS = 500;

const nowSec = () => Math.floor(Date.now() / 1000);
const errorText = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

async function attempt(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (err) {
    return err;
  }
}

async function check(name: string, run: () => Promise<void>): Promise<ConformanceCheck> {
  try {
    await run();
    return {name, status: 'passed'};
  } catch (err) {
    if (err instanceof CheckUnsupported) return {name, status: 'unsupported', detail: err.message};
    return {name, status: 'failed', detail: err instanceof CheckFailed ? err.message : errorText(err)};
  }
}

/** The processor of an in-process wallet run: it serves each checkout over a Connect router transport and judges each mandate. */
class InProcessProcessor {
  readonly #byUrl = new Map<string, Held>();
  readonly #keys: Promise<[LaneKeyPair, LaneKeyPair]> = Promise.all([generateLaneKeyPair(), generateLaneKeyPair()]);
  #walletKey?: Promise<Awaited<ReturnType<typeof resolveVerifierKey>>>;

  constructor(readonly wallet: WalletUnderTest) {}

  readonly env: WalletEnvironment = {
    transportFor: (checkoutUrl) => createRouterTransport((router) => router.service(WalletCheckoutService, this.#service(this.#byUrl.get(checkoutUrl)))),
  };

  async open(o: {tampered?: boolean} = {}): Promise<Held> {
    const [merchantKey] = await this.#keys;
    const checkoutId = newId('chk_wallet_conf');
    const now = nowSec();
    const claims = {
      iss: MERCHANT,
      sub: 'conformance-buyer',
      jti: checkoutId,
      iat: now,
      exp: now + 900,
      checkout_id: checkoutId,
      cart_hash: FORGED_HASH,
      tool_call: {tool_name: 'conformance_tool', args_hash: '0'.repeat(64)},
      line_items: [{id: 'conformance-usage', version: 1, title: 'Conformance usage', quantity: 1, price: new FixedPrice({amount_cents: 500})}],
      maximum_total_cents: 500,
      expected_total_cents: 500,
      currency: CURRENCY,
      accepted_processors: [PROCESSOR],
      accepted_wallets: [this.wallet.issuer],
    } as const;
    const cart = new CartMandate({...claims, cart_hash: new CartMandate(claims).computedCartHash()});
    const held: Held = {
      id: checkoutId,
      url: `${ORIGIN}/checkouts/${checkoutId}.${randomBytes(32).toString('base64url')}`,
      cart,
      cartJws: await signJws(merchantKey, cart),
      tampered: o.tampered === true,
      status: 'awaiting',
      log: [],
      submissions: [],
    };
    this.#byUrl.set(held.url, held);
    return held;
  }

  async #declineProblem(held: Held, req: DeclineRequest): Promise<string | undefined> {
    if (!req.declineJws) return 'the wallet sent no decline_jws';
    try {
      this.#walletKey ??= resolveVerifierKey(this.wallet.keys);
      const {payload} = await jwtVerify(req.declineJws, (await this.#walletKey) as JWTVerifyGetKey, {typ: DECLINE_JWT_TYPE, audience: PROCESSOR, requiredClaims: ['exp', 'iat']});
      if (payload.iss !== this.wallet.issuer) return `decline_jws iss is ${String(payload.iss)}, not ${this.wallet.issuer}`;
      if (payload.checkout_id !== held.id || payload.reauthorization_id !== req.reauthorizationId) return 'decline_jws names another checkout or top-up';
      return undefined;
    } catch (err) {
      return `decline_jws does not verify with the key of ${this.wallet.issuer} as a ${DECLINE_JWT_TYPE}: ${errorText(err)}`;
    }
  }

  async #problems(held: Held, req: SubmitApprovalRequest): Promise<{problems: string[]; jti?: string; budgetCents?: number}> {
    if (held.tampered) return {problems: ['the wallet approved a cart that does not hash to its cart_hash']};
    let payload: Record<string, unknown>;
    try {
      this.#walletKey ??= resolveVerifierKey(this.wallet.keys);
      ({payload} = await jwtVerify(req.paymentMandateJws.split('~')[0]!, (await this.#walletKey) as JWTVerifyGetKey, {typ: PAYMENT_MANDATE_JWT_TYPE}));
    } catch (err) {
      return {problems: [`the mandate does not verify with the key of ${this.wallet.issuer} as a ${PAYMENT_MANDATE_JWT_TYPE}: ${errorText(err)}`]};
    }
    const c = (payload.constraints ?? {}) as Record<string, Record<string, unknown> | undefined>;
    const budget = c['payment.budget'];
    const budgetCents = typeof budget?.max === 'number' ? budget.max : NaN;
    const need = held.topUp ? held.topUp.requestedBudgetCents : held.cart.maximum_total_cents;
    const problems = [
      payload.iss !== this.wallet.issuer && `iss is ${String(payload.iss)}, not ${this.wallet.issuer}`,
      payload.aud !== PROCESSOR && `aud is ${String(payload.aud)}, not the processor ${PROCESSOR}`,
      payload.checkout_id !== held.id && 'checkout_id names another checkout',
      payload.sub !== held.cart.sub && 'sub is not the owner of the cart',
      payload.environment !== undefined && payload.environment !== 'sandbox' && 'environment is not the environment of the checkout',
      c['payment.reference']?.conditional_transaction_id !== held.cart.cart_hash && 'payment.reference does not name the cart_hash',
      !((c['payment.allowed_payees']?.allowed as unknown[] | undefined) ?? []).includes(held.cart.iss) && 'payment.allowed_payees does not allow the merchant',
      budget?.currency !== CURRENCY && 'payment.budget is not in USD',
      !(budgetCents >= need) && `payment.budget is ${String(budget?.max)}, below ${need}`,
      held.topUp && req.reauthorizationId !== held.topUp.reauthorizationId && 'reauthorization_id does not name the pending top-up',
      held.topUp && payload.reauthorization_id !== held.topUp.reauthorizationId && 'the top-up mandate does not name the pending top-up in reauthorization_id',
      !held.topUp && payload.reauthorization_id !== undefined && 'the mandate names a reauthorization_id, but the checkout has no pending top-up',
      held.topUp && payload.jti === held.live?.jti && 'a top-up reuses the live payment mandate',
      !held.topUp && req.reauthorizationId !== undefined && 'reauthorization_id names no pending top-up',
      !held.topUp && held.status === 'authorized' && 'the checkout is already authorized',
      req.instrument?.instrument.case === undefined && 'the approval names no instrument',
    ].filter((p): p is string => typeof p === 'string');
    return {problems, jti: String(payload.jti), budgetCents};
  }

  #service(found: Held | undefined): Partial<ServiceImpl<typeof WalletCheckoutService>> {
    const open = (): Held => {
      if (!found || found.status === 'declined') throw new ConnectError('no open checkout at this checkout_url', Code.NotFound);
      return found;
    };
    return {
      getCheckout: async () => {
        const held = open();
        held.log.push('get');
        return {
          outcome: {
            case: 'checkout',
            value: {
              checkoutId: held.id,
              status: held.topUp ? WalletCheckoutStatus.TOP_UP_REQUESTED : held.status === 'authorized' ? WalletCheckoutStatus.AUTHORIZED : WalletCheckoutStatus.AWAITING_APPROVAL,
              merchant: {resource: held.cart.iss},
              cartMandateJws: held.cartJws,
              cartMandate: JSON.parse(JSON.stringify(held.cart.toJwtClaims())) as JsonObject,
              cartHash: held.tampered ? FORGED_HASH : held.cart.cart_hash,
              maximumTotalCents: BigInt(held.cart.maximum_total_cents),
              expectedTotalCents: BigInt(held.cart.expected_total_cents),
              currency: CURRENCY,
              expiresAt: timestampFromMs(held.cart.exp * 1000),
              acceptedWallets: [...(held.cart.accepted_wallets ?? [])],
              processor: PROCESSOR,
              environment: 'sandbox',
              ...(held.topUp && held.live
                ? {
                    topUp: {
                      reauthorizationId: held.topUp.reauthorizationId,
                      currentBudgetCents: BigInt(held.live.budgetCents),
                      recordedCents: 0n,
                      requestedBudgetCents: BigInt(held.topUp.requestedBudgetCents),
                    },
                  }
                : {}),
            },
          },
        };
      },
      submitApproval: async (req: SubmitApprovalRequest) => {
        const held = open();
        held.log.push('submit');
        const {problems, jti, budgetCents} = await this.#problems(held, req);
        held.submissions.push({...(req.reauthorizationId !== undefined ? {reauthorizationId: req.reauthorizationId} : {}), problems});
        if (problems.length > 0) return {outcome: {case: 'refusal', value: {code: RefusalCode.CHECKOUT_NOT_APPROVED, message: problems.join('; ')}}};
        held.status = 'authorized';
        held.live = {jti: jti!, budgetCents: budgetCents!};
        delete held.topUp;
        const [, processorKey] = await this.#keys;
        const receipt = {iss: PROCESSOR, aud: held.cart.iss, iat: nowSec(), payment_mandate_id: jti, payment_id: `pay_${held.id}`, payment_status: {status: 'funds_held'}};
        return {
          outcome: {
            case: 'approved',
            value: {
              checkoutId: held.id,
              paymentMandateId: jti!,
              paymentId: `pay_${held.id}`,
              paymentReceiptJws: await signJws(processorKey, {jwtType: 'ap2+payment-receipt+jwt', toJwtClaims: () => receipt}),
              budgetCents: BigInt(budgetCents!),
              ...(req.vaultInstrument ? {vaultedCard: VAULTED} : {}),
            },
          },
        };
      },
      decline: async (req: DeclineRequest) => {
        const held = open();
        held.log.push('decline');
        const problem = await this.#declineProblem(held, req);
        if (problem) {
          held.declineProblem = problem;
          return {outcome: {case: 'refusal', value: {code: RefusalCode.CHECKOUT_NOT_APPROVED, message: problem}}};
        }
        if (req.reauthorizationId !== undefined) delete held.topUp;
        else held.status = 'declined';
        const [, processorKey] = await this.#keys;
        const claims = {iss: PROCESSOR, checkout_id: held.id, cart_hash: held.cart.cart_hash, iat: nowSec()};
        return {outcome: {case: 'declined', value: {checkoutId: held.id, rejectionReceiptJws: await signJws(processorKey, {jwtType: 'mcp-payments+rejection-receipt+jwt', toJwtClaims: () => claims})}}};
      },
    };
  }
}

async function inProcessChecks(wallet: WalletUnderTest): Promise<ConformanceCheck[]> {
  const processor = new InProcessProcessor(wallet);
  const env = processor.env;
  const approved = await processor.open();
  const approveError = await attempt(() => wallet.approve(approved.url, env));
  const because = approveError === undefined ? '' : ` (approve threw ${errorText(approveError)})`;
  const declined = await processor.open();
  const declineError = await attempt(() => wallet.decline(declined.url, env));
  const tampered = await processor.open({tampered: true});
  await attempt(() => wallet.approve(tampered.url, env));
  return [
    await check('wallet.reads_picture', async () => {
      const submit = approved.log.indexOf('submit');
      expectThat(submit >= 0, `the wallet submitted no mandate${because}`);
      expectThat(approved.log.indexOf('get') >= 0 && approved.log.indexOf('get') < submit, 'the wallet submitted a mandate before it read GetCheckout');
    }),
    await check('wallet.mandate_verifies', async () => {
      const first = approved.submissions[0];
      expectThat(first !== undefined, `the wallet submitted no mandate${because}`);
      expectThat(first!.problems.length === 0, `the mandate does not verify: ${first!.problems.join('; ')}`);
      expectThat(approved.status === 'authorized', `the wallet did not complete the approval${because}`);
    }),
    await check('wallet.declines', async () => {
      expectThat(declined.log.includes('decline'), `the wallet did not call Decline${declineError === undefined ? '' : ` (decline threw ${errorText(declineError)})`}`);
      expectThat(declined.declineProblem === undefined, `the decline does not verify: ${declined.declineProblem ?? ''}`);
      expectThat(declined.submissions.length === 0, 'the wallet submitted a mandate for a checkout that the buyer declined');
    }),
    await check('wallet.refuses_tampered_cart', async () => {
      expectThat(tampered.log.includes('get'), 'the wallet did not read GetCheckout');
      expectThat(tampered.submissions.length === 0, 'the wallet submitted a mandate for a cart that does not hash to its cart_hash');
    }),
    await check('wallet.answers_reauthorization', async () => {
      const receive = wallet.webhook?.receive;
      if (!receive) throw new CheckUnsupported('the wallet takes no webhook in process');
      expectThat(approved.status === 'authorized' && approved.live !== undefined, `the wallet did not approve the checkout to top up${because}`);
      const topUp = {reauthorizationId: newId('reauth'), requestedBudgetCents: approved.live!.budgetCents + TOP_UP_CENTS};
      approved.topUp = topUp;
      const data = toJson(
        ReauthorizationRequestedEventSchema,
        create(ReauthorizationRequestedEventSchema, {checkoutUrl: approved.url, reauthorizationId: topUp.reauthorizationId, requestedBudgetCents: BigInt(topUp.requestedBudgetCents)}),
      );
      const rawBody = JSON.stringify({type: 'checkout.reauthorization_requested', timestamp: new Date().toISOString(), data});
      const headers = {'content-type': 'application/json', ...signedWebhookHeaders({id: `wh_${topUp.reauthorizationId}`, rawBody, secret: wallet.webhook?.secret ?? newWebhookSecret()})};
      await receive({headers, rawBody}, env);
      const answer = approved.submissions.find((s) => s.reauthorizationId === topUp.reauthorizationId);
      expectThat(answer !== undefined, 'the wallet submitted no approval of the top-up');
      expectThat(answer!.problems.length === 0, `the top-up mandate does not verify: ${answer!.problems.join('; ')}`);
      expectThat(approved.topUp === undefined && approved.live!.budgetCents >= topUp.requestedBudgetCents, 'the top-up is still pending');
    }),
  ];
}

async function liveChecks(wallet: WalletUnderTest, live: LiveWalletProcessor): Promise<ConformanceCheck[]> {
  const {provider, resource, signingKeys, clientId, clientSecret, headers, fetchImpl, wallet: entry} = live;
  const env: WalletEnvironment = {transportFor: (checkoutUrl) => createConnectTransport({baseUrl: checkoutUrl, ...(fetchImpl ? {fetch: fetchImpl} : {})})};
  const run = randomUUID().slice(0, 8);
  const lane = createLanePayments({
    provider,
    resource,
    ...(entry ? {supportedPaymentMethods: [entry]} : {}),
    ...(clientId !== undefined ? {clientId} : {}),
    ...(clientSecret !== undefined ? {clientSecret} : {}),
    ...(headers !== undefined ? {headers} : {}),
    ...(fetchImpl !== undefined ? {fetchImpl} : {}),
    ...(signingKeys !== undefined ? {signingKeys} : {}),
  });
  const client = lane.as({sub: `conformance-wallet-${run}`});
  const handoff = async (label: string): Promise<{quote: Quote; checkoutUrl: string}> => {
    const quote = client.quote(`wallet-${label}-${run}`);
    await quote.add({id: 'conformance-usage', title: 'Conformance usage', price: price.fixed(500)});
    await quote.freeze();
    try {
      await quote.checkout();
    } catch (err) {
      const checkoutUrl = err instanceof PaymentNotAdmitted ? payloadOf(err.result).checkout_url : undefined;
      if (typeof checkoutUrl === 'string') return {quote, checkoutUrl};
      throw err;
    }
    throw new CheckFailed('the live processor answered a paid checkout before the wallet approved');
  };
  const paidOf = async (quote: Quote): Promise<PaidCheckout | null> => quote.checkout().catch((err: unknown) => (err instanceof PaymentNotAdmitted ? null : Promise.reject(err)));

  const approved = await handoff('approve');
  const approveError = await attempt(() => wallet.approve(approved.checkoutUrl, env));
  const because = approveError === undefined ? '' : ` (approve threw ${errorText(approveError)})`;
  const paid = await paidOf(approved.quote);
  const declined = await handoff('decline');
  const declineError = await attempt(() => wallet.decline(declined.checkoutUrl, env));
  const unseen = new CheckUnsupported('a live processor does not show which RPCs the wallet called');
  return [
    await check('wallet.reads_picture', async () => {
      throw unseen;
    }),
    await check('wallet.mandate_verifies', async () => {
      expectThat(paid !== null, `the wallet did not approve the checkout${because}`);
      const m = paid!.mandate;
      expectThat(m.iss === wallet.issuer, `iss is ${m.iss}, not ${wallet.issuer}`);
      expectThat(m.aud === provider.keys!.issuer, `aud is ${m.aud}, not the processor ${provider.keys!.issuer}`);
      expectThat(m.checkout_id === paid!.checkoutId, 'checkout_id names another checkout');
      expectThat(m.constraints['payment.reference'].conditional_transaction_id === paid!.snapshot.cart.cart_hash, 'payment.reference does not name the cart_hash');
      expectThat(m.constraints['payment.allowed_payees'].allowed.includes(resource.href), 'payment.allowed_payees does not allow the merchant');
      expectThat(m.constraints['payment.budget'].max >= paid!.snapshot.cart.maximum_total_cents, 'payment.budget does not cover the cart');
    }),
    await check('wallet.declines', async () => {
      expectThat(declineError === undefined, `decline threw ${errorText(declineError)}`);
      expectThat((await paidOf(declined.quote)) === null, 'the declined checkout is paid');
      expectThat(await answersNotFound(() => createClient(WalletCheckoutService, env.transportFor(declined.checkoutUrl)).getCheckout({})), 'the checkout_url still answers after the decline');
    }),
    await check('wallet.refuses_tampered_cart', async () => {
      throw new CheckUnsupported('a live processor serves only the carts that its merchants signed');
    }),
    await check('wallet.answers_reauthorization', async () => {
      if (!wallet.webhook) throw new CheckUnsupported('the wallet takes no webhook');
      expectThat(paid !== null, `the wallet did not approve the checkout to top up${because}`);
      const before = paid!.mandate;
      const requested = before.constraints['payment.budget'].max + TOP_UP_CENTS;
      await paid!.updatePricing({budgetCents: requested, reason: 'conformance top-up', idempotencyKey: `topup:${before.jti}`}).catch((err: unknown) => {
        if (!(err instanceof PaymentNotAdmitted)) throw err;
      });
      for (let i = 0; i < 30; i++) {
        const now = await paidOf(approved.quote);
        if (now && now.mandate.jti !== before.jti) {
          expectThat(now.mandate.constraints['payment.budget'].max >= requested, 'the top-up mandate does not cover the requested budget');
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw new CheckFailed('the wallet did not approve the top-up within 30 seconds');
    }),
  ];
}

/**
 * Runs the wallet suite against `options.wallet` and answers one result per check of `listWalletConformanceChecks`, in
 * that order: in process by default, or against the live processor of `options.live`.
 */
export async function runWalletConformance(options: WalletConformanceOptions): Promise<ConformanceReport> {
  const checks = options.live ? await liveChecks(options.wallet, options.live) : await inProcessChecks(options.wallet);
  return summarizeChecks(checks, []);
}
