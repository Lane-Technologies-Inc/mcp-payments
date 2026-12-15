export type Delivery = {artifact: string; amountCents: number; checks: Readonly<Record<string, boolean>>};

export type JobState = {status: 'in_progress'} | {status: 'delivered'; delivery: Delivery} | {status: 'accepted'; delivery: Delivery} | {status: 'cancelled'};

export type Job = {
  readonly jobId: string;
  readonly sub: string;
  readonly checkoutId: string;
  readonly quoteCents: number;
  readonly criteria: readonly string[];
} & JobState;

export type JobBook = {
  open(job: Omit<Job, keyof JobState>): Job;
  get(sub: string, jobId: string): Job | null;
  deliver(sub: string, jobId: string, delivery: Delivery): Job;
  accept(sub: string, jobId: string): Job;
  cancel(sub: string, jobId: string): Job | null;
};

export function createJobBook(): JobBook {
  const jobs = new Map<string, Job>();
  const keyOf = (sub: string, jobId: string) => JSON.stringify([sub, jobId]);
  const set = (sub: string, jobId: string, state: JobState): Job => {
    const job = jobs.get(keyOf(sub, jobId));
    if (!job) throw new Error(`no job ${jobId} for this caller`);
    const {jobId: id, sub: owner, checkoutId, quoteCents, criteria} = job;
    const next: Job = {jobId: id, sub: owner, checkoutId, quoteCents, criteria, ...state};
    jobs.set(keyOf(sub, jobId), next);
    return next;
  };
  return {
    open(job) {
      const key = keyOf(job.sub, job.jobId);
      const known = jobs.get(key);
      if (known) return known;
      const opened: Job = {...job, status: 'in_progress'};
      jobs.set(key, opened);
      return opened;
    },
    get: (sub, jobId) => jobs.get(keyOf(sub, jobId)) ?? null,
    deliver(sub, jobId, delivery) {
      const job = jobs.get(keyOf(sub, jobId));
      if (!job) throw new Error(`no job ${jobId} for this caller`);
      if (!Number.isSafeInteger(delivery.amountCents) || delivery.amountCents < 1 || delivery.amountCents > job.quoteCents) {
        throw new RangeError(`a delivery bills 1 to ${job.quoteCents} integer cents, not ${delivery.amountCents}`);
      }
      return set(sub, jobId, {status: 'delivered', delivery});
    },
    accept(sub, jobId) {
      const job = jobs.get(keyOf(sub, jobId));
      if (job?.status !== 'delivered') throw new Error(`job ${jobId} has no delivery to accept`);
      return set(sub, jobId, {status: 'accepted', delivery: job.delivery});
    },
    cancel: (sub, jobId) => (jobs.has(keyOf(sub, jobId)) ? set(sub, jobId, {status: 'cancelled'}) : null),
  };
}
