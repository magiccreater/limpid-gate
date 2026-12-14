/**
 * Run review jobs (T-008b): "scan and review revision R", inside the app, in
 * a request of its own (Gen 3 caps a request at 60 s; the webhook only queues
 * the job and starts the jobs route).
 *
 * For each leased job: skip it if R is no longer the PR's current revision;
 * otherwise fetch R's exact base...head diff, record the scan evidence,
 * reserve the day's review budget, run every reviewer within the job's
 * deadline, settle the actual cost, and queue a reconcile so the gate
 * re-evaluates and publishes. Every way this can go wrong records a failure
 * or an error, never a pass: no diff, no model, no budget, a timeout.
 */
import { backoffMs, beforeDeadline, JobDeadlineError, MAX_ATTEMPTS, PUBLISH_MARGIN_MS } from "../gate/jobs";
import type { LedgerStore, ReviewJob } from "../ledger/store";
import { planChunks, DEFAULT_REVIEW_LIMITS, type ReviewLimits } from "./chunk";
import { costUsd, priceOf, worstCaseUsage, type PriceTable } from "./cost";
import { buildReviewPrompt } from "./prompt";
import { MAX_OUTPUT_TOKENS } from "./reviewer";
import { runModelReviews } from "./run";
import { recordScanEvidence, SCANNER_SOURCE } from "./scan-evidence";
import type { ReviewModel, Reviewer } from "./types";

/** How long a runner holds a review job. */
export const REVIEW_LEASE_MS = 120_000;
/** A drain request's review time: inside the 60 s request cap, with room to answer. */
export const REVIEW_BUDGET_MS = 45_000;

export interface ReviewConfig {
  reviewers: Reviewer[];
  /** The Bedrock model client (T-008c). Absent: reviews record an error, so the gate stays closed. */
  model?: ReviewModel;
  prices: PriceTable;
  /** Most an installation may spend on model reviews per UTC day. */
  dailyCapUsd: number;
  limits?: ReviewLimits;
}

export interface ReviewRunnerDeps {
  store: LedgerStore;
  github(githubInstallationId: number, owner: string, repo: string, signal?: AbortSignal): Promise<{ compareDiff?(base: string, head: string, signal?: AbortSignal): Promise<string | null> }>;
  reviews: ReviewConfig;
}

export interface ReviewRunResult {
  reviewed: number[];
  skipped: number[];
  retried: number[];
  dead: number[];
  /** Leased jobs whose outcome couldn't be recorded (lease lost) or that weren't reached in budget. */
  lost: number[];
}

/** Prompt text around each chunk (instructions and schema), in characters: the floor of the estimate. */
const PROMPT_OVERHEAD_CHARS = 3_000;

/**
 * The most a review of `diff` can cost: per chunk, the larger of its built prompt and the chunk plus
 * a fixed allowance, all at worst-case tokens, with the full output allowance, once per reviewer.
 * A sent call that fails is metered at its built prompt's worst case, so it never exceeds this.
 */
export function estimateReviewCost(diff: string, reviewers: Reviewer[], prices: PriceTable, limits: ReviewLimits = DEFAULT_REVIEW_LIMITS): number {
  const plan = planChunks(diff, limits);
  if (plan.kind !== "ok") return 0; // too large: no model is called
  const promptChars = plan.chunks.reduce((sum, chunk) => {
    const prompt = buildReviewPrompt(chunk, plan.chunks.length);
    return sum + Math.max(prompt.system.length + prompt.user.length, chunk.text.length + PROMPT_OVERHEAD_CHARS);
  }, 0);
  const usage = worstCaseUsage(promptChars, MAX_OUTPUT_TOKENS * plan.chunks.length);
  return reviewers.reduce((sum, r) => sum + costUsd(usage, priceOf(prices, r.modelId)), 0);
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** Record every configured reviewer's attempt as one outcome with a reason (no model was called). */
async function recordReviewersWithout(store: LedgerStore, job: ReviewJob, reviewers: Reviewer[], status: "fail" | "error", title: string, detail: string, guard: () => void) {
  for (const reviewer of reviewers) {
    guard();
    const { evidenceId } = await store.startAttempt(job.revisionId, "model_review", reviewer.family, reviewer.modelId);
    guard();
    await store.finishAttempt(evidenceId, {
      status,
      blockingCount: 1,
      findings: [{ severity: "high", file: null, line: null, title, detail, blocking: true }],
    });
  }
}

async function reviewRevision(deps: ReviewRunnerDeps, job: ReviewJob, deadline: number, now: () => Date, signal: AbortSignal, guard: () => void): Promise<"reviewed" | "skipped"> {
  const { store, reviews } = deps;
  guard();
  const snapshot = await store.snapshot(job.revisionId);
  if (!snapshot.current) return "skipped"; // the PR moved on; its new revision has its own job

  const gh = await deps.github(job.githubInstallationId, job.owner, job.repo, signal);
  if (!gh.compareDiff) throw new Error("this GitHub client can't fetch a diff");
  const diff = await gh.compareDiff(job.baseSha, job.headSha, signal);

  if (diff === null) {
    // GitHub can't give us the diff (too large): nothing can vouch for it, so the scan and every review fail.
    const reason = "GitHub could not provide this diff (too large to generate). Split the pull request or get a human review.";
    for (const kind of ["secret_scan", "pattern_scan"] as const) {
      guard();
      const { evidenceId } = await store.startAttempt(job.revisionId, kind, SCANNER_SOURCE);
      guard();
      await store.finishAttempt(evidenceId, { status: "fail", blockingCount: 1, findings: [{ title: "Diff unavailable", detail: reason, blocking: true }] });
    }
    await recordReviewersWithout(store, job, reviews.reviewers, "fail", "Too large to review", reason, guard);
    return "reviewed";
  }

  await recordScanEvidence(store, job.revisionId, diff, guard);
  if (reviews.reviewers.length === 0) return "reviewed";

  if (!reviews.model) {
    await recordReviewersWithout(store, job, reviews.reviewers, "error", "Reviewer not connected", "No Bedrock model client is configured for reviews.", guard);
    return "reviewed";
  }

  const limits = reviews.limits ?? DEFAULT_REVIEW_LIMITS;
  const estimate = estimateReviewCost(diff, reviews.reviewers, reviews.prices, limits);
  const day = utcDay(now());
  guard();
  if (!(await store.reserveReviewBudget(job.installationId, day, estimate, reviews.dailyCapUsd))) {
    await recordReviewersWithout(
      store,
      job,
      reviews.reviewers,
      "error",
      "Daily review budget reached",
      `This installation's model review budget for ${day} (UTC) is $${reviews.dailyCapUsd.toFixed(2)}; this review would need up to $${estimate.toFixed(4)}. It will be retried tomorrow, or a human can review it.`,
      guard,
    );
    return "reviewed";
  }

  let spent = 0;
  try {
    const outcomes = await runModelReviews({
      ledger: store,
      revisionId: job.revisionId,
      diff,
      reviewers: reviews.reviewers,
      model: reviews.model,
      prices: reviews.prices,
      deadline,
      now,
      limits,
      signal,
      guard,
    });
    spent = outcomes.reduce((sum, o) => sum + o.costUsd, 0);
  } finally {
    // Release the reservation whatever happened; what was spent is what the outcomes metered.
    await store.settleReviewSpend(job.installationId, day, estimate, spent);
  }
  return "reviewed";
}

export async function runReviewJobs(deps: ReviewRunnerDeps, options: { now?: () => Date; limit?: number; budgetMs?: number } = {}): Promise<ReviewRunResult> {
  const now = options.now ?? (() => new Date());
  const start = now();
  const runDeadline = start.getTime() + (options.budgetMs ?? REVIEW_BUDGET_MS);
  const jobs = await deps.store.takeReviewJobs(start, new Date(start.getTime() + REVIEW_LEASE_MS), options.limit ?? 1);
  const result: ReviewRunResult = { reviewed: [], skipped: [], retried: [], dead: [], lost: [] };

  for (const job of jobs) {
    const deadline = Math.min(runDeadline, job.leaseUntil.getTime() - PUBLISH_MARGIN_MS);
    const remaining = deadline - now().getTime();
    if (remaining <= 0) {
      result.lost.push(job.id); // not reached: its lease expires and the next run takes it
      continue;
    }
    const controller = new AbortController();
    const guard = () => {
      if (controller.signal.aborted || now().getTime() >= deadline) throw new JobDeadlineError(`review job ${job.id}: past its deadline, so it may not write`);
    };
    const timer = setTimeout(() => controller.abort(new JobDeadlineError(`review job ${job.id} did not finish within ${remaining} ms`)), remaining);
    const attempts = job.attempts + 1;
    let outcome: "done" | { retryAt: Date; error: string } | { dead: string };
    let kind: "reviewed" | "skipped" = "reviewed";
    try {
      kind = await beforeDeadline(reviewRevision(deps, job, deadline, now, controller.signal, guard), deadline, `review job ${job.id}`, now);
      outcome = "done";
      if (kind === "reviewed") {
        // The gate re-evaluates the revision with its new evidence and publishes.
        await deps.store.enqueueReconcile({ githubInstallationId: job.githubInstallationId, owner: job.owner, repo: job.repo, prNumber: job.prNumber });
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      outcome = attempts >= MAX_ATTEMPTS ? { dead: error } : { retryAt: new Date(now().getTime() + backoffMs(attempts)), error };
    } finally {
      clearTimeout(timer);
      controller.abort(new JobDeadlineError(`review job ${job.id}: run finished`));
    }
    const recorded = await deps.store.finishReviewJob(job, attempts, outcome);
    if (recorded === "lost") result.lost.push(job.id);
    else if (recorded === "dead") result.dead.push(job.id);
    else if (recorded === "retry") result.retried.push(job.id);
    else (kind === "skipped" ? result.skipped : result.reviewed).push(job.id);
  }
  return result;
}
