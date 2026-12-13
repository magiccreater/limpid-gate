/**
 * Runs reconcile jobs (T-006).
 *
 * A job is "reconcile this PR": the runner reads GitHub's current state and
 * publishes the gate check if it disagrees, so a delayed or repeated run can
 * never replay an old verdict. A failed run is retried with exponential
 * backoff, at most MAX_ATTEMPTS times, then marked dead. A run stops taking
 * new jobs once its time budget is spent, and stays well inside the lease.
 *
 * Each job also gets a hard deadline: the run's budget, or PUBLISH_MARGIN_MS
 * before its lease ends, whichever is first. At that deadline its GitHub calls
 * are aborted, the run stops waiting for it, and it may no longer publish, so
 * a stalled worker can't publish after a replacement worker took the job over
 * (Codex review of #10) and can't hold a webhook past its budget.
 */
import type { LedgerStore, ReconcileJob } from "../ledger/store";

export const MAX_ATTEMPTS = 5;
export const BASE_DELAY_MS = 5_000;
export const LEASE_MS = 60_000;
/** Inside a webhook (GitHub waits 10 s) and well under LEASE_MS for the drain endpoint. */
export const DEFAULT_BUDGET_MS = 6_000;
/** A webhook's whole budget, counted from when the request arrives: it answers by then. */
export const WEBHOOK_BUDGET_MS = 8_000;
/** The last part of that budget, kept for recording the delivery's outcome and answering. */
export const WEBHOOK_FINISH_RESERVE_MS = 1_000;
/**
 * A job may start a publish only while its lease has at least this long left.
 * Each GitHub call is capped at GITHUB_CALL_TIMEOUT_MS (5 s, in github/app.ts),
 * so a publish is sent at least 10 s before another worker can take the lease.
 */
export const PUBLISH_MARGIN_MS = 15_000;

/** Raised when a job's run is past its deadline or no longer holds the lease. */
export class JobDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobDeadlineError";
  }
}

/**
 * Waits for `work` until `deadline` (epoch ms on the `now` clock), then rejects with
 * JobDeadlineError. The work itself isn't cancelled (pass a signal for that); this
 * only guarantees the caller stops waiting, e.g. on a ledger call that hangs.
 */
export async function beforeDeadline<T>(work: Promise<T>, deadline: number, what: string, now: () => Date = () => new Date()): Promise<T> {
  work.catch(() => {}); // if the deadline wins, a later failure is expected and ignored
  const remaining = deadline - now().getTime();
  if (remaining <= 0) throw new JobDeadlineError(`${what}: no time left`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new JobDeadlineError(`${what} did not finish within ${remaining} ms`)), remaining);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export interface JobContext {
  /** Epoch ms by which this run of the job must stop. */
  deadline: number;
  /** Aborted at the deadline or once the run is over. Pass it to every GitHub call. */
  signal: AbortSignal;
  /** Throws JobDeadlineError unless this run may still publish. Call it right before every publish. */
  assertCanPublish(): void;
}

export interface JobRunner {
  /** Reconciles the job's PR against GitHub's current state. Throws on failure. */
  run(job: ReconcileJob, ctx: JobContext): Promise<void>;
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
    const jobDeadline = Math.min(deadline, job.leaseUntil.getTime() - PUBLISH_MARGIN_MS);
    const remaining = jobDeadline - now().getTime();
    if (remaining <= 0) {
      // Not reached: its lease expires and the next run takes it.
      result.skipped.push(job.id);
      continue;
    }
    const attempts = job.attempts + 1;
    const controller = new AbortController();
    const ctx: JobContext = {
      deadline: jobDeadline,
      signal: controller.signal,
      assertCanPublish() {
        if (controller.signal.aborted) throw new JobDeadlineError(`job ${job.id}: this run is over, so it may not publish`);
        if (now().getTime() >= jobDeadline) throw new JobDeadlineError(`job ${job.id}: past its deadline, so it may not publish`);
      },
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new JobDeadlineError(`job ${job.id} did not finish within ${remaining} ms`);
        controller.abort(error);
        reject(error);
      }, remaining);
    });
    let outcome: Parameters<LedgerStore["finishJob"]>[2];
    try {
      const running = runner.run(job, ctx);
      running.catch(() => {}); // if the deadline wins, a later failure of the abandoned run is expected
      await Promise.race([running, expired]);
      outcome = "done";
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      outcome = attempts >= MAX_ATTEMPTS ? { dead: error } : { retryAt: new Date(now().getTime() + backoffMs(attempts)), error };
    } finally {
      clearTimeout(timer);
      // The run is over either way: abort its GitHub calls and block any later publish.
      controller.abort(new JobDeadlineError(`job ${job.id}: run finished`));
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
