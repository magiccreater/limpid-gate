/**
 * Runs reconcile jobs (T-006).
 *
 * A job is "reconcile this PR": the runner reads GitHub's current state and
 * publishes the gate check if it disagrees, so a delayed or repeated run can
 * never replay an old verdict. A failed run is retried with exponential
 * backoff, at most MAX_ATTEMPTS times, then marked dead. A run stops taking
 * new jobs once its time budget is spent, and stays well inside the lease.
 */
import type { LedgerStore, ReconcileJob } from "../ledger/store";

export const MAX_ATTEMPTS = 5;
export const BASE_DELAY_MS = 5_000;
export const LEASE_MS = 60_000;
/** Inside a webhook (GitHub waits 10 s) and well under LEASE_MS for the drain endpoint. */
export const DEFAULT_BUDGET_MS = 6_000;
/** A webhook's whole budget, counted from when the request arrives. */
export const WEBHOOK_BUDGET_MS = 8_000;

export interface JobRunner {
  /** Reconciles the job's PR against GitHub's current state. Throws on failure. */
  run(job: ReconcileJob): Promise<void>;
}

export interface RunResult {
  done: number[];
  retried: number[];
  dead: number[];
  /** Ran fine, but an event arrived during the run: pending and due again now. */
  rerun: number[];
  /** Leased jobs whose outcome couldn't be recorded (lease lost) or that weren't reached in budget. */
  skipped: number[];
}

/** Delay before the next try after `failures` failures: 5 s, 10 s, 20 s, 40 s. */
export function backoffMs(failures: number): number {
  return BASE_DELAY_MS * 2 ** (failures - 1);
}

export async function runReconcileJobs(
  store: LedgerStore,
  runner: JobRunner,
  options: { now?: () => Date; limit?: number; ids?: number[]; budgetMs?: number } = {},
): Promise<RunResult> {
  const now = options.now ?? (() => new Date());
  const start = now();
  const deadline = start.getTime() + Math.min(options.budgetMs ?? DEFAULT_BUDGET_MS, LEASE_MS / 2);
  const jobs = await store.takeDue(start, new Date(start.getTime() + LEASE_MS), options.limit ?? 10, options.ids);
  const result: RunResult = { done: [], retried: [], dead: [], rerun: [], skipped: [] };

  for (const job of jobs) {
    if (now().getTime() >= deadline) {
      // Not reached: its lease expires and the next run takes it.
      result.skipped.push(job.id);
      continue;
    }
    const attempts = job.attempts + 1;
    let outcome: Parameters<LedgerStore["finishJob"]>[2];
    try {
      await runner.run(job);
      outcome = "done";
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      outcome = attempts >= MAX_ATTEMPTS ? { dead: error } : { retryAt: new Date(now().getTime() + backoffMs(attempts)), error };
    }
    const recorded = await store.finishJob(job, attempts, outcome);
    if (recorded === "lost") result.skipped.push(job.id);
    else if (recorded === "done") result.done.push(job.id);
    else if (recorded === "rerun") result.rerun.push(job.id);
    else if (recorded === "dead") result.dead.push(job.id);
    else result.retried.push(job.id);
  }
  return result;
}
