/**
 * @file `WalletActor`, the wallet that the processor suite plays: it reads a checkout at its `checkout_url` over
 * `mcp_payments.wallet.v1.CheckoutService`, signs open payment mandates and revocations with its key, and approves,
 * tops up, declines and revokes there.
 */

import {randomUUID} from 'node:crypto';
import {Code, ConnectError, createClient, type Client} from '@connectrpc/connect';
import {createConnectTransport} from '@connectrpc/connect-web';
import type {Approved, Checkout} from '@getonlane/mcp-payments-proto/wallet/v1';
import {WalletCheckoutService} from '../transport/services.js';
import {CURRENCY} from '../definitions.js';
import type {LaneKeyPair} from '../lib/crypto.js';
import {signJws} from '../mandates/mandate.js';
import {CheckFailed, caseOf, expectThat} from './harness.js';
import type {ConformanceInstrument} from './specs.js';

/** The `typ` of a payment mandate that a wallet signs. */
export const PAYMENT_MANDATE_JWT_TYPE = 'ap2+payment+jwt';

/** The `typ` of a revocation that a wallet signs. */
export const REVOCATION_JWT_TYPE = 'mcp-payments+revocation+jwt';

/** The `typ` of a decline that a wallet signs. */
export const DECLINE_JWT_TYPE = 'mcp-payments+decline+jwt';

/** A wallet key and the issuer it signs as. */
export type WalletIdentity = {readonly key: LaneKeyPair; readonly issuer: string};

const instrumentOf = (i: ConformanceInstrument) =>
  'processorToken' in i
    ? {instrument: {case: 'processorToken' as const, value: {token: i.processorToken}}}
    : 'heldAuthorization' in i
      ? {instrument: {case: 'heldAuthorization' as const, value: {authorizationId: i.heldAuthorization}}}
      : {instrument: {case: 'vaultedCard' as const, value: {cardId: i.vaultedCard}}};

/** Answers a copy of `url` whose last character differs, so the capability in it no longer opens the checkout. */
export const forgedUrl = (url: string): string => `${url.slice(0, -1)}${url.endsWith('A') ? 'B' : 'A'}`;

/** Answers whether `run` throws the Connect error `NotFound`. */
export async function answersNotFound(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return false;
  } catch (err) {
    return ConnectError.from(err).code === Code.NotFound;
  }
}

/** The wallet that the processor suite plays at each `checkout_url`, with its key and the instrument that pays. */
export class WalletActor {
  readonly #fetch: typeof fetch | undefined;
  readonly #instrument: ConformanceInstrument;

  constructor(
    readonly identity: WalletIdentity,
    options: {fetchImpl?: typeof fetch; instrument?: ConformanceInstrument} = {},
  ) {
    this.#fetch = options.fetchImpl;
    this.#instrument = options.instrument ?? {processorToken: 'tok_conformance'};
  }

  client(checkoutUrl: string): Client<typeof WalletCheckoutService> {
    return createClient(WalletCheckoutService, createConnectTransport({baseUrl: checkoutUrl, ...(this.#fetch ? {fetch: this.#fetch} : {})}));
  }

  /** Reads the picture of the checkout at `checkoutUrl`, and fails the check for any other answer. */
  async picture(checkoutUrl: string): Promise<Checkout> {
    const res = await this.client(checkoutUrl).getCheckout({});
    if (res.outcome.case !== 'checkout') throw new CheckFailed(`GetCheckout answered ${caseOf(res)}, expected the checkout`);
    return res.outcome.value;
  }

  /** Signs an open payment mandate for `shown`, by default for the budget that it asks for, as `as` (default: this wallet). */
  async mandate(shown: Checkout, o: {budgetCents?: number; as?: WalletIdentity} = {}): Promise<{jws: string; jti: string}> {
    const signer = o.as ?? this.identity;
    const cart = shown.cartMandate as {iss: string; sub: string};
    const now = Math.floor(Date.now() / 1000);
    const jti = `pm_${randomUUID().replace(/-/g, '')}`;
    const budget = o.budgetCents ?? Number(shown.topUp?.requestedBudgetCents ?? shown.maximumTotalCents);
    const claims = {
      vct: 'mandate.payment.open.1',
      iss: signer.issuer,
      sub: cart.sub,
      aud: shown.processor,
      jti,
      iat: now,
      exp: now + 600,
      checkout_id: shown.checkoutId,
      ...(shown.environment ? {environment: shown.environment} : {}),
      ...(shown.topUp ? {reauthorization_id: shown.topUp.reauthorizationId} : {}),
      constraints: {
        'payment.budget': {max: budget, currency: CURRENCY},
        'payment.allowed_payees': {allowed: [cart.iss]},
        'payment.reference': {conditional_transaction_id: shown.cartHash},
      },
    };
    return {jws: await signJws(signer.key, {jwtType: PAYMENT_MANDATE_JWT_TYPE, toJwtClaims: () => claims}), jti};
  }

  /** Submits `jws` for the checkout at `checkoutUrl`, with the pending top-up of `shown` when it has one. */
  submit(checkoutUrl: string, shown: Checkout, jws: string) {
    return this.client(checkoutUrl).submitApproval({
      paymentMandateJws: jws,
      instrument: instrumentOf(this.#instrument),
      ...(shown.topUp ? {reauthorizationId: shown.topUp.reauthorizationId} : {}),
    });
  }

  /** Reads the checkout, approves it or its pending top-up, and fails the check unless the processor approves. */
  async approve(checkoutUrl: string): Promise<Approved> {
    const shown = await this.picture(checkoutUrl);
    expectThat(shown.acceptedWallets.includes(this.identity.issuer), `the cart does not accept the wallet ${this.identity.issuer}`);
    const res = await this.submit(checkoutUrl, shown, (await this.mandate(shown)).jws);
    if (res.outcome.case !== 'approved') throw new CheckFailed(`SubmitApproval answered ${caseOf(res)}, expected approved`);
    expectThat(res.outcome.value.checkoutId === shown.checkoutId, 'SubmitApproval approved another checkout');
    return res.outcome.value;
  }

  /** Signs a decline of `shown`, or of its pending top-up, and sends it. */
  async decline(checkoutUrl: string, shown: Checkout, reason?: string) {
    const now = Math.floor(Date.now() / 1000);
    const reauthorizationId = shown.topUp?.reauthorizationId;
    const claims = {iss: this.identity.issuer, aud: shown.processor, checkout_id: shown.checkoutId, ...(reauthorizationId ? {reauthorization_id: reauthorizationId} : {}), iat: now, exp: now + 300};
    const declineJws = await signJws(this.identity.key, {jwtType: DECLINE_JWT_TYPE, toJwtClaims: () => claims});
    return this.client(checkoutUrl).decline({declineJws, ...(reason ? {reason} : {}), ...(reauthorizationId ? {reauthorizationId} : {})});
  }

  /** Signs a revocation of the live payment mandate `paymentMandateId` of `shown` and sends it. */
  async revoke(checkoutUrl: string, shown: Checkout, paymentMandateId: string) {
    const now = Math.floor(Date.now() / 1000);
    const claims = {iss: this.identity.issuer, aud: shown.processor, checkout_id: shown.checkoutId, payment_mandate_id: paymentMandateId, iat: now, exp: now + 300};
    const revocationJws = await signJws(this.identity.key, {jwtType: REVOCATION_JWT_TYPE, toJwtClaims: () => claims});
    return this.client(checkoutUrl).revoke({revocationJws, reason: 'conformance'});
  }
}
