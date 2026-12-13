// Small in-memory registry for long actions started from the page (send to Target, …): the request returns at once
// with a job id, the page polls /api/jobs/:id for a progress bar and time left. No hanging requests, no 502s.
import { randomUUID } from 'node:crypto';

export type JobProgress = { done: number; total: number; last?: string };
export type Job = { id: string; kind: string; label: string; startedAt: number; finishedAt?: number; progress: JobProgress; finished: boolean; result?: any; error?: string };
const jobs = new Map<string, Job>();

export function startJob(kind: string, label: string, run: (progress: (p: Partial<JobProgress>) => void) => Promise<any>): Job {
  const job: Job = { id: randomUUID(), kind, label, startedAt: Date.now(), progress: { done: 0, total: 0 }, finished: false };
  jobs.set(job.id, job);
  run((p) => { job.progress = { ...job.progress, ...p }; })
    .then((r) => { job.result = r; })
    .catch((e) => { job.error = e?.message ?? String(e); })
    .finally(() => { job.finished = true; job.finishedAt = Date.now(); });
  // forget finished jobs after an hour
  for (const [k, j] of jobs) if (j.finished && Date.now() - (j.finishedAt ?? 0) > 3600_000) jobs.delete(k);
  return job;
}
export const getJob = (id: string) => jobs.get(id) ?? null;
