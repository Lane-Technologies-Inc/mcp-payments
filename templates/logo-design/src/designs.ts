import {REVISIONS, type Brief, type DesignPackage} from './studio.js';

export type Delivery = {round: number; artifact: DesignPackage; amountCents: number; checks: Readonly<Record<string, boolean>>};

export type DesignState =
  | {status: 'in_progress'}
  | {status: 'delivered'; delivery: Delivery}
  | {status: 'accepted'; delivery: Delivery}
  | {status: 'cancelled'};

export type Design = {
  readonly designId: string;
  readonly sub: string;
  readonly checkoutId: string;
  readonly brief: Brief;
  readonly quoteCents: number;
  readonly criteria: readonly string[];
} & DesignState;

export type DesignBook = {
  open(design: Omit<Design, keyof DesignState>): Design;
  get(sub: string, designId: string): Design | null;
  deliver(sub: string, designId: string, delivery: Delivery): Design;
  accept(sub: string, designId: string): Design;
  cancel(sub: string, designId: string): Design | null;
};

export function createDesignBook(): DesignBook {
  const designs = new Map<string, Design>();
  const keyOf = (sub: string, designId: string) => JSON.stringify([sub, designId]);
  const known = (sub: string, designId: string) => {
    const design = designs.get(keyOf(sub, designId));
    if (!design) throw new Error(`no design ${designId} for this caller`);
    return design;
  };
  const set = (sub: string, designId: string, state: DesignState): Design => {
    const {designId: id, sub: owner, checkoutId, brief, quoteCents, criteria} = known(sub, designId);
    const next: Design = {designId: id, sub: owner, checkoutId, brief, quoteCents, criteria, ...state};
    designs.set(keyOf(sub, designId), next);
    return next;
  };
  return {
    open(design) {
      const key = keyOf(design.sub, design.designId);
      const prior = designs.get(key);
      if (prior) return prior;
      const opened: Design = {...design, status: 'in_progress'};
      designs.set(key, opened);
      return opened;
    },
    get: (sub, designId) => designs.get(keyOf(sub, designId)) ?? null,
    deliver(sub, designId, delivery) {
      const design = known(sub, designId);
      if (delivery.round > 1 + REVISIONS) throw new Error(`design ${designId} has no revision rounds left`);
      if (!Number.isSafeInteger(delivery.amountCents) || delivery.amountCents < 1 || delivery.amountCents > design.quoteCents) {
        throw new RangeError(`a delivery bills 1 to ${design.quoteCents} integer cents, not ${delivery.amountCents}`);
      }
      return set(sub, designId, {status: 'delivered', delivery});
    },
    accept(sub, designId) {
      const design = known(sub, designId);
      if (design.status !== 'delivered') throw new Error(`design ${designId} has no delivery to accept`);
      return set(sub, designId, {status: 'accepted', delivery: design.delivery});
    },
    cancel: (sub, designId) => (designs.has(keyOf(sub, designId)) ? set(sub, designId, {status: 'cancelled'}) : null),
  };
}
