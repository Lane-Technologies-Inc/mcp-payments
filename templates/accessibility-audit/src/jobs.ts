import {randomUUID} from 'node:crypto';
import type {AuditReport, AuditResult} from './audit.js';

export type AuditState =
  | {status: 'running'; polls: number}
  | {status: 'completed'; report: AuditReport}
  | {status: 'failed'; error: string}
  | {status: 'delivered'; report: AuditReport}
  | {status: 'released'; error: string};

export type AuditJob = {readonly jobId: string; readonly sub: string; readonly checkoutId: string; readonly url: string} & AuditState;

export type RunAudit = (url: string) => AuditResult;

export type AuditQueue = {
  readonly pollsToFinish: number;
  enqueue(input: {sub: string; checkoutId: string; url: string}): AuditJob;
  get(jobId: string): AuditJob | null;
  poll(jobId: string): AuditJob | null;
  update(jobId: string, state: AuditState): AuditJob;
  size(): number;
};

export function createAuditQueue(run: RunAudit, pollsToFinish = 3): AuditQueue {
  const jobs = new Map<string, AuditJob>();
  const byCheckout = new Map<string, string>();
  const update = (jobId: string, state: AuditState): AuditJob => {
    const {jobId: id, sub, checkoutId, url} = jobs.get(jobId)!;
    const next = {jobId: id, sub, checkoutId, url, ...state};
    jobs.set(jobId, next);
    return next;
  };
  return {
    pollsToFinish,
    enqueue(input) {
      const known = byCheckout.get(input.checkoutId);
      if (known) return jobs.get(known)!;
      const job: AuditJob = {jobId: `job_${randomUUID()}`, ...input, status: 'running', polls: 0};
      jobs.set(job.jobId, job);
      byCheckout.set(input.checkoutId, job.jobId);
      return job;
    },
    get: (jobId) => jobs.get(jobId) ?? null,
    poll(jobId) {
      const job = jobs.get(jobId);
      if (job?.status !== 'running') return job ?? null;
      if (job.polls + 1 < pollsToFinish) return update(jobId, {status: 'running', polls: job.polls + 1});
      const result = run(job.url);
      return update(jobId, result.ok ? {status: 'completed', report: result.report} : {status: 'failed', error: result.error});
    },
    update,
    size: () => jobs.size,
  };
}
