/**
 * @file The payment methods of a merchant: the checks of `createLanePayments({supportedPaymentMethods})` and of a
 * per-call list, which may only narrow it, and their wire form on `FreezeQuote`.
 */

import {checkProvider, HOSTED_CARD_CHECKOUT, type PaymentMethod, type Provider} from '../transport/providers.js';

const keyOf = (m: PaymentMethod): string => (m === HOSTED_CARD_CHECKOUT ? m : `wallet ${m.keys!.issuer}`);

/**
 * Answers the frozen list `methods` of `who` when each entry is `HOSTED_CARD_CHECKOUT` or a wallet entry that
 * `checkProvider` accepts, and no entry repeats the hosted card checkout, the issuer or the approval tool of another.
 * Throws a `TypeError` that names `at` and the entry for anything else, for an empty list, and for
 * `HOSTED_CARD_CHECKOUT` when `processor` hosts no wallet.
 */
export function checkedPaymentMethods(methods: unknown, at: string, who: string, processor: Provider): readonly PaymentMethod[] {
  if (!Array.isArray(methods)) throw new TypeError(`${who} takes ${at} as a list of payment methods`);
  if (methods.length === 0) throw new TypeError(`${at} needs at least one payment method`);
  const seen = new Map<string, number>();
  for (const [i, m] of (methods as unknown[]).entries()) {
    const entry = `${at}[${i}]`;
    if (m === HOSTED_CARD_CHECKOUT) {
      if (!processor.processor?.hostedWallet) throw new TypeError(`${entry} is HOSTED_CARD_CHECKOUT, but the processor hosts no card checkout`);
    } else if (typeof m === 'object' && m !== null) {
      checkProvider(m as Provider, entry, 'wallet');
    } else {
      throw new TypeError(`${entry} is neither HOSTED_CARD_CHECKOUT nor a wallet entry of defineProvider`);
    }
    const keys = m === HOSTED_CARD_CHECKOUT ? [keyOf(m)] : [keyOf(m as Provider), `tool ${(m as Provider).wallet!.approvalMcpTool}`];
    const earlier = keys.map((k) => seen.get(k)).find((n) => n !== undefined);
    if (earlier !== undefined) throw new TypeError(`${entry} repeats ${at}[${earlier}]`);
    for (const k of keys) seen.set(k, i);
  }
  return Object.freeze([...(methods as PaymentMethod[])]);
}

/**
 * Answers the per-call list `methods` of `who` when `checkedPaymentMethods` accepts it and the merchant's list
 * `merchant` holds each entry. Throws a `TypeError` that names the entry otherwise: a call can narrow the merchant's
 * methods, never widen them.
 */
export function narrowedPaymentMethods(merchant: readonly PaymentMethod[], methods: unknown, at: string, who: string, processor: Provider): readonly PaymentMethod[] {
  const list = checkedPaymentMethods(methods, at, who, processor);
  const held = new Set(merchant.map(keyOf));
  const outside = list.findIndex((m) => !held.has(keyOf(m)));
  if (outside >= 0) throw new TypeError(`${at}[${outside}] is not a payment method of this merchant: list it in createLanePayments({supportedPaymentMethods})`);
  return list;
}

/** Answers the wire form of `methods` on `FreezeQuote`: the issuers of its wallets, and whether it holds the hosted card checkout. */
export function paymentMethodsWire(methods: readonly PaymentMethod[]): {wallets: string[]; hostedCard: boolean} {
  return {
    wallets: methods.filter((m): m is Provider => m !== HOSTED_CARD_CHECKOUT).map((w) => w.keys!.issuer),
    hostedCard: methods.includes(HOSTED_CARD_CHECKOUT),
  };
}

/**
 * Answers the issuers that a CartMandate of `methods` may accept: the issuer of each wallet, and the issuer of the
 * hosted wallet of `processor` for `HOSTED_CARD_CHECKOUT`.
 */
export function acceptedIssuersOf(methods: readonly PaymentMethod[], processor: Provider): string[] {
  const hosted = processor.processor?.hostedWallet?.issuer;
  return methods.flatMap((m) => (m === HOSTED_CARD_CHECKOUT ? (hosted ? [hosted] : []) : [m.keys!.issuer]));
}
