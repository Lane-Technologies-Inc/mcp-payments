import {randomUUID} from 'node:crypto';

export type AuditState =
  | {status: 'running'}
  | {status: 'completed'; report: string}
  | {status: 'failed'; error: string}
  | {status: 'delivered'; report: string}
  | {status: 'released'; error: string};

export type AuditJob = {readonly jobId: string; readonly sub: string; readonly checkoutId: string; readonly url: string} & AuditState;

export type RunAudit = (url: string) => Promise<string>;

export type AuditQueue = {
  enqueue(input: {sub: string; checkoutId: string; url: string}): AuditJob;
  get(jobId: string): AuditJob | null;
  update(jobId: string, state: AuditState): AuditJob;
};

export function createAuditQueue(run: RunAudit): AuditQueue {
  const jobs = new Map<string, AuditJob>();
  const byCheckout = new Map<string, string>();
  const update = (jobId: string, state: AuditState): AuditJob => {
    const {jobId: id, sub, checkoutId, url} = jobs.get(jobId)!;
    const next = {jobId: id, sub, checkoutId, url, ...state};
    jobs.set(jobId, next);
    return next;
  };
  return {
    enqueue(input) {
      const known = byCheckout.get(input.checkoutId);
      if (known) return jobs.get(known)!;
      const job: AuditJob = {jobId: `job_${randomUUID()}`, ...input, status: 'running'};
      jobs.set(job.jobId, job);
      byCheckout.set(input.checkoutId, job.jobId);
      run(input.url).then(
        (report) => update(job.jobId, {status: 'completed', report}),
        (err: unknown) => update(job.jobId, {status: 'failed', error: err instanceof Error ? err.message : String(err)}),
      );
      return job;
    },
    get: (jobId) => jobs.get(jobId) ?? null,
    update,
  };
}
