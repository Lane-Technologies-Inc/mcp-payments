export type CreditLedger = {
  balance(sub: string): number;
  grant(sub: string, credits: number, purchaseKey: string): number;
  spend(sub: string, credits: number): boolean;
};

const whole = (credits: number, min: number) => {
  if (!Number.isSafeInteger(credits) || credits < min) throw new RangeError(`credits must be an integer of at least ${min}, not ${credits}`);
};

export function createCreditLedger(): CreditLedger {
  const balances = new Map<string, number>();
  const granted = new Set<string>();
  const balance = (sub: string) => balances.get(sub) ?? 0;
  return {
    balance,
    grant(sub, credits, purchaseKey) {
      whole(credits, 1);
      if (!granted.has(purchaseKey)) {
        granted.add(purchaseKey);
        balances.set(sub, balance(sub) + credits);
      }
      return balance(sub);
    },
    spend(sub, credits) {
      whole(credits, 0);
      if (balance(sub) < credits) return false;
      balances.set(sub, balance(sub) - credits);
      return true;
    },
  };
}
