import type {CheckoutHandoffPayload, WalletOption} from '../src/checkout/handoff.js';

export function handoffWallet<K extends 'tool' | 'approval_url'>(handoff: CheckoutHandoffPayload, kind: K): Extract<WalletOption, Record<K, string>> | undefined {
  return handoff.wallets.find((w): w is Extract<WalletOption, Record<K, string>> => w[kind] !== undefined);
}
