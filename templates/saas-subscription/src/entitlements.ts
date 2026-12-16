import type {Instant} from '@getonlane/mcp-payments';

export type EntitlementStatus = 'active' | 'paused' | 'cancelled';

export type Entitlement = {
  readonly sub: string;
  readonly checkoutId: string;
  readonly plan: string;
  readonly status: EntitlementStatus;
  readonly paidThrough: Instant | null;
  readonly changedAt: Instant;
};

export type EntitlementChange = {status: EntitlementStatus; paidThrough: Instant | null; at: Instant};

export type EntitlementStore = {
  start(input: {sub: string; checkoutId: string; plan: string; paidThrough: Instant | null}): Entitlement;
  get(sub: string): Entitlement | null;
  apply(checkoutId: string, change: EntitlementChange): Entitlement | null;
};

export const hasAccess = (e: Entitlement, nowMs = Date.now()): boolean =>
  e.status === 'active' || (e.paidThrough !== null && Date.parse(e.paidThrough) > nowMs);

export function createEntitlementStore(): EntitlementStore {
  const bySub = new Map<string, Entitlement>();
  const subOf = new Map<string, string>();
  return {
    start(input) {
      const known = bySub.get(input.sub);
      if (known?.checkoutId === input.checkoutId) return known;
      const started: Entitlement = {...input, status: 'active', changedAt: new Date().toISOString()};
      bySub.set(input.sub, started);
      subOf.set(input.checkoutId, input.sub);
      return started;
    },
    get: (sub) => bySub.get(sub) ?? null,
    apply(checkoutId, change) {
      const sub = subOf.get(checkoutId);
      const known = sub === undefined ? undefined : bySub.get(sub);
      if (!known || known.checkoutId !== checkoutId) return null;
      if (change.status !== 'cancelled' && (known.status === 'cancelled' || change.at < known.changedAt)) return known;
      const next: Entitlement = {...known, status: change.status, paidThrough: change.paidThrough, changedAt: change.at};
      bySub.set(known.sub, next);
      return next;
    },
  };
}
