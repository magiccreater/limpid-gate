/**
 * Run review jobs (T-008b): "scan and review revision R", inside the app, in
 * a request of its own (Gen 3 caps a request at 60 s; the webhook only queues
 * the job and starts the jobs route).
 *
 * For each leased job: skip it if R is no longer the PR's current revision;
 * otherwise fetch R's exact base...head diff, record the scan evidence,
 * reserve the review's cost bound under the day's cap (a hard cap: the bound
 * covers every call failing at its worst), run every reviewer within the job's
 * deadline, settle the actual cost, and queue a reconcile so the gate
 * re-evaluates and publishes. Every way this can go wrong records a failure
 * or an error, never a pass: no diff, no model, no budget, a timeout. A job
 * stopped by the budget waits without using an attempt: a couple of minutes if
 * running reviews hold the money, or the next UTC day if it is spent.
 */
import { backoffMs, beforeDeadline, JobDeadlineError, MAX_ATTEMPTS, PUBLISH_MARGIN_MS } from "../gate/jobs";
import { latestAttempts } from "../gate/evaluate";
import { resolveAuthor } from "../gate/authorship";
import type { GateGitHub, PullSnapshot } from "../gate/reconcile";
import { policyFromConfig } from "../gate/policy";
import { POLICY_FILE } from "../gate/repo-policy";
import { modelFamilyOf } from "../models/registry";
import { NO_AI_KEY, type LedgerStore, type RepoId, type ReviewJob } from "../ledger/store";
import { planChunks, DEFAULT_REVIEW_LIMITS, type ReviewLimits } from "./chunk";
import { callTokenBound, costUsd, priceOf, type PriceTable } from "./cost";
import { buildReviewPrompt } from "./prompt";
import { hostedServiceOf } from "./hosted";
import { MAX_OUTPUT_TOKENS } from "./reviewer";
import { runModelReviews, type ReviewerOutcome } from "./run";
import { recordScanEvidence, SCANNER_SOURCE } from "./scan-evidence";
import { QUANTUM_CRYPTO_SOURCE, WEAK_CRYPTO_SOURCE } from "../contracts";
import { candidatesOf, type ReviewModel, type Reviewer } from "./types";

/** How long a runner holds a review job. */
export const REVIEW_LEASE_MS = 120_000;
/** A drain request's review time: inside the 60 s request cap, with room to answer. */
export const REVIEW_BUDGET_MS = 45_000;
/** How long a job waits when running reviews hold the budget: by then their leases have ended. */
export const BUDGET_HOLD_RETRY_MS = REVIEW_LEASE_MS;
/** How long a job waits while the repository's policy file is invalid. */
export const INVALID_POLICY_RETRY_MS = 5 * 60_000;
/** How long a job waits while its repository has no usable AI keys (T-029). */
export const NO_AI_KEY_RETRY_MS = 60 * 60_000;
/** For this long, a run whose job only waits for keys takes another: other people's waiting jobs mustn't use up the drains. */
const KEEP_TAKING_MS = 10_000;

/** Waits before repeating a review no service answered (T-026): long enough for a per-minute limit, then an outage, then a daily limit. */
export const UNAVAILABLE_RETRY_MS: readonly number[] = [90_000, 15 * 60_000, 2 * 3_600_000, 12 * 3_600_000];

/** The client that reviews a repository, or why it has none. `model` absent: the operator's own setup is incomplete. */
export type ModelChoice = { model?: ReviewModel } | { missing: { title: string; detail: string } };

export interface ReviewConfig {
  /** Enabled by the deployed configuration. Offline fixtures may omit it. */
  requireTrustedAuthor?: true;
  /** Ask no model about a revision a scan already blocks (T-028). Absent: review it anyway. */
  skipBlocked?: true;
  reviewers: Reviewer[];
  /**
   * The operator's client (T-008c, T-026). Absent: reviews record an error, so the gate stays closed.
   * Jobs use it directly only in offline fixtures; the deployed configuration always sets `modelFor`.
   */
  model?: ReviewModel;
  /** Whose keys review this repository (T-029). Asked again for every job, so one job's client never reaches another. */
  modelFor?(repo: RepoId): Promise<ModelChoice>;
  prices: PriceTable;
  /** Most an installation may spend on model reviews per UTC day. */
  dailyCapUsd: number;
  limits?: ReviewLimits;
}

type ReviewGitHub = Partial<Pick<GateGitHub, "getPull">> & {
  compareDiff?(base: string, head: string, signal?: AbortSignal): Promise<string | null>;
  /** The App's installation the repository is under now, or null. */
  installation?(signal?: AbortSignal): Promise<number | null>;
};

export interface ReviewRunnerDeps {
  store: LedgerStore;
  github(githubInstallationId: number, owner: string, repo: string, signal?: AbortSignal): Promise<ReviewGitHub>;
  reviews: ReviewConfig;
  /** One structured event per job. Never a diff, a prompt or a model's reply. */
  log?: (event: Record<string, unknown>) => void;
}

export interface ReviewRunResult {
  reviewed: number[];
  skipped: number[];
  retried: number[];
  dead: number[];
  /** Leased jobs whose outcome couldn't be recorded (lease lost) or that weren't reached in budget. */
  lost: number[];
  /** Jobs that run again later without using an attempt: in minutes if running reviews hold the budget or the policy file is invalid, in an hour if the repository has no AI keys, or at the next UTC day if the budget is spent. */
  deferred: number[];
}

/** `moved`: GitHub shows the PR closed or on other commits, so the job ends, but may be queued again. `deferUntil` waits without using an attempt; `unavailable` uses one. */
type ReviewOutcomeKind = "reviewed" | "moved" | "skipped" | { deferUntil: Date; reason: string; noAiKey?: true } | { unavailable: string };

/**
 * Reserve each reviewer’s full input allowance and capped output per chunk.
 * costUsd rounds per reviewer, matching the ledger and fallback charges.
 */
export function estimateReviewCost(diff: string, reviewers: Reviewer[], prices: PriceTable, limits: ReviewLimits = DEFAULT_REVIEW_LIMITS, model?: ReviewModel): number {
  const plan = planChunks(diff, limits);
  if (plan.kind !== "ok") return 0; // too large: no model is called
  const usage = plan.chunks
    .map((chunk) => {
      const prompt = buildReviewPrompt(chunk, plan.chunks.length); // the nonce's length is fixed, so its bytes are too
      return callTokenBound(prompt.system, prompt.user, MAX_OUTPUT_TOKENS);
    })
    .reduce((u, c) => ({ inputTokens: u.inputTokens + c.inputTokens, outputTokens: u.outputTokens + c.outputTokens }), { inputTokens: 0, outputTokens: 0 });
  // Every backup may be tried after the models before it, so reserve them all.
  const estimate = reviewers.flatMap(candidatesOf).reduce((sum, id) => {
    const ceiling = model?.inputCeiling?.(id);
    const inputTokens = ceiling === undefined ? usage.inputTokens : ceiling * plan.chunks.length;
    const outputCeiling = model?.outputCeiling?.(id);
    const outputTokens = outputCeiling === undefined ? usage.outputTokens : outputCeiling * plan.chunks.length;
    return sum + costUsd({ inputTokens, outputTokens }, priceOf(prices, id));
  }, 0);
  return Number(estimate.toFixed(6));
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** The start of the next UTC day, when a budget-stopped job runs again. */
export const nextUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));

/** Record every configured reviewer's attempt as one outcome with a reason (no model was called). */
async function recordReviewersWithout(store: LedgerStore, job: ReviewJob, reviewers: Reviewer[], status: "fail" | "error", title: string, detail: string, guard: () => void, mark: object = {}) {
  for (const reviewer of reviewers) {
    guard();
    const { evidenceId } = await store.startAttempt(job.revisionId, "model_review", reviewer.family, reviewer.modelId);
    guard();
    await store.finishAttempt(evidenceId, {
      status,
      blockingCount: 1,
      findings: [{ severity: "high", file: null, line: null, title, detail, blocking: true, ...mark }],
    });
  }
}

const waitForKeys = (now: () => Date): ReviewOutcomeKind => ({ deferUntil: new Date(now().getTime() + NO_AI_KEY_RETRY_MS), reason: "the repository has no usable AI keys", noAiKey: true });

/** Whether GitHub still shows the revision this job is about, in an open PR. */
const isJobs = (pull: PullSnapshot, job: ReviewJob) => pull.state === "open" && pull.number === job.prNumber && pull.baseSha === job.baseSha && pull.headSha === job.headSha;

/** The client for the job's repository, by the ids GitHub gives now. */
async function chooseModel(reviews: ReviewConfig, job: ReviewJob, gh: ReviewGitHub, pull: PullSnapshot | null, signal: AbortSignal): Promise<ModelChoice> {
  if (!reviews.modelFor) return { model: reviews.model };
  if (!pull || !gh.installation) throw new Error("cannot tell whose AI keys to use without the repository's ids");
  // An installation's token can still read a public repository that was transferred away, so ask who has it now.
  if ((await gh.installation(signal)) !== job.githubInstallationId) throw new Error("the repository is no longer under this job's installation");
  return reviews.modelFor({ githubInstallationId: job.githubInstallationId, githubRepoId: pull.baseRepoId });
}

async function reviewRevision(deps: ReviewRunnerDeps, job: ReviewJob, deadline: number, now: () => Date, signal: AbortSignal, guard: () => void): Promise<ReviewOutcomeKind> {
  const { store, reviews } = deps;
  guard();
  const snapshot = await store.snapshot(job.revisionId);
  if (!snapshot.current) return "skipped"; // the PR moved on; its new revision has its own job

  const gh = await deps.github(job.githubInstallationId, job.owner, job.repo, signal);
  if (!gh.compareDiff) throw new Error("this GitHub client can't fetch a diff");

  const latest = [...latestAttempts(snapshot.evidence).values()].filter((e) => e.kind === "model_review");
  const keyless = reviews.modelFor && latest.some((e) => e.status === "error") ? await store.keylessReviews(job.revisionId) : [];
  const isKeyless = (source: string) => latest.some((e) => e.source === source && keyless.some((k) => k.source === source && k.attemptNum === e.attemptNum));
  if (keyless.length > 0 && latest.every((e) => e.status === "pass" || isKeyless(e.source)) && gh.getPull) {
    // Scanned, and waiting for keys since. Without them there is nothing to add to the ledger.
    const pull = await gh.getPull(job.prNumber, signal);
    if (!isJobs(pull, job)) return "moved";
    if ("missing" in (await chooseModel(reviews, job, gh, pull, signal))) return waitForKeys(now);
  }

  const diff = await gh.compareDiff(job.baseSha, job.headSha, signal);

  if (diff === null) {
    // GitHub can't give us the diff (too large): nothing can vouch for it, so the scan and every review fail.
    const reason = "GitHub could not provide this diff (too large to generate). Split the pull request or get a human review.";
    for (const [kind, source] of [["secret_scan", SCANNER_SOURCE], ["pattern_scan", SCANNER_SOURCE], ["pattern_scan", WEAK_CRYPTO_SOURCE], ["pattern_scan", QUANTUM_CRYPTO_SOURCE]] as const) {
      guard();
      const { evidenceId } = await store.startAttempt(job.revisionId, kind, source);
      guard();
      await store.finishAttempt(evidenceId, { status: "fail", blockingCount: 1, findings: [{ title: "Diff unavailable", detail: reason, blocking: true }] });
    }
    await recordReviewersWithout(store, job, reviews.reviewers, "fail", "Too large to review", reason, guard);
    return "reviewed";
  }

  const scan = await recordScanEvidence(store, job.revisionId, diff, guard);
  if (reviews.reviewers.length === 0) return "reviewed";
  if (reviews.skipBlocked) {
    // Only the server's own rules: a repository's file can't lower them, and changing them starts a new revision.
    // The scan gives the same answer every time, so this revision can never pass, whatever a model says.
    const server = policyFromConfig([], reviews.reviewers.length);
    if ((server.secretScan === "block" && scan.secret.blockingCount > 0) || (server.weakCrypto === "block" && scan.weakCrypto.blockingCount > 0)) return "reviewed";
  }

  let reviewers = reviews.reviewers;
  let isPublic = false; // until GitHub says so
  let pull: PullSnapshot | null = null;
  if (reviews.requireTrustedAuthor) {
    // The leased job carries a mutable repo name, so re-read GitHub's numeric
    // repo ID and both SHAs before sending code to any paid reviewer.
    guard();
    if (!gh.getPull) throw new Error("cannot verify review authorship without a pull snapshot");
    pull = await gh.getPull(job.prNumber, signal);
    if (!isJobs(pull, job)) return "moved";
    // The gate fails on an invalid file whatever the reviews say, so don't pay for them. Wait rather than finish:
    // the job would otherwise never run if the file is repaired before the gate has seen it broken.
    if (pull.repoPolicy?.kind === "invalid") return { deferUntil: new Date(now().getTime() + INVALID_POLICY_RETRY_MS), reason: `${POLICY_FILE} on the base branch is invalid` };
    isPublic = pull.isPublic === true;
    const family = resolveAuthor(pull);
    if (!family) return "reviewed";
    reviewers = reviewers.filter(r => r.family !== family && modelFamilyOf(r.modelId) === r.family);
    // Fewer eligible families than the policy needs can never pass, so don't pay for a partial set.
    const needed = Math.max(2, pull.repoPolicy?.kind === "ok" ? pull.repoPolicy.policy.minModelFamilies ?? 0 : 0);
    if (new Set(reviewers.map(r => r.family)).size < needed) return "reviewed";
  }

  // A reviewer that already answered on this revision isn't asked, or paid, again. The evidence decides, not
  // `job.attempts`: that stays at 0 if the process died before it could finish the job.
  const prior = snapshot.evidence.filter((e) => e.kind === "model_review" && e.counts);
  if (prior.length > 0) {
    const invalid = await store.invalidReviews(job.revisionId);
    // Any attempt, from any model: the list may have changed since, and nothing the others say can change a "fail".
    if (prior.some((e) => e.status === "fail" || (e.status === "error" && invalid.some((i) => i.source === e.source && i.attemptNum === e.attemptNum)))) return "reviewed";
    reviewers = reviewers.filter((r) => !latest.some((e) => e.status === "pass" && e.source === r.family && e.modelId != null && candidatesOf(r).includes(e.modelId)));
    if (reviewers.length === 0) return "reviewed";
  }

  const choice = await chooseModel(reviews, job, gh, pull, signal);
  const model = "missing" in choice ? undefined : choice.model;
  if ("missing" in choice && (isPublic || !reviewers.flatMap(candidatesOf).some(hostedServiceOf))) {
    // Once per revision. The error isn't final, so the first run after the keys are saved reviews the change.
    await recordReviewersWithout(store, job, reviewers.filter((r) => !isKeyless(r.family)), "error", choice.missing.title, choice.missing.detail, guard, NO_AI_KEY);
    return waitForKeys(now);
  }

  if (!model && !("missing" in choice)) {
    await recordReviewersWithout(store, job, reviewers, "error", "Reviewer not connected", "No model client is configured for these reviewers.", guard);
    return "reviewed";
  }

  if (!model || (!isPublic && reviewers.flatMap(candidatesOf).some((id) => model.publicOnly?.(id)))) {
    // Send nothing to any reviewer: the rest could never meet the quorum the operator configured.
    await recordReviewersWithout(store, job, reviewers, "error", "Private repository not sent", "A configured reviewer's host can't be held to zero data retention, so it may only review public repositories.", guard);
    return "reviewed";
  }

  const limits = reviews.limits ?? DEFAULT_REVIEW_LIMITS;
  const estimate = estimateReviewCost(diff, reviewers, reviews.prices, limits, model);
  // One clock reading for the budget's day and its end, so midnight passing in between can't skip a day.
  const checkedAt = now();
  const day = utcDay(checkedAt);
  guard();
  if (estimate > reviews.dailyCapUsd) {
    // No day's budget could ever cover it, so waiting would loop forever.
    await recordReviewersWithout(
      store,
      job,
      reviewers,
      "error",
      "Review exceeds the daily budget",
      `This review needs up to $${estimate.toFixed(4)}, more than the whole daily review budget of $${reviews.dailyCapUsd.toFixed(2)}. Split the pull request or get a human review.`,
      guard,
    );
    return "reviewed";
  }
  const reservation = await store.reserveJobBudget(job, day, estimate, reviews.dailyCapUsd);
  if (!reservation) {
    const at = now();
    const held = await store.budgetFreesSoon(job.installationId, day, estimate, reviews.dailyCapUsd, at);
    const deferUntil = new Date(Math.min(nextUtcDay(checkedAt).getTime(), held ? at.getTime() + BUDGET_HOLD_RETRY_MS : Infinity));
    const retryTime = `${deferUntil.toISOString().slice(11, 16)} UTC`;
    await recordReviewersWithout(
      store,
      job,
      reviewers,
      "error",
      held ? "Waiting for running reviews" : "Daily review budget reached",
      held
        ? `Reviews already running hold the rest of this installation's $${reviews.dailyCapUsd.toFixed(2)} daily review budget until they finish; this review needs up to $${estimate.toFixed(4)}. It can run again from ${retryTime}, or a human can review it.`
        : `This installation's model review budget for ${day} (UTC) is $${reviews.dailyCapUsd.toFixed(2)}; this review needs up to $${estimate.toFixed(4)}. It can run again from ${retryTime}, or a human can review it.`,
      guard,
    );
    return { deferUntil, reason: held ? "running reviews hold the daily review budget" : "daily review budget reached" };
  }

  const charges = new Map<string, number>();
  let overage = false;
  let outcomes: ReviewerOutcome[];
  try {
    outcomes = await runModelReviews({
      onCharge(reviewer, cost, exceeded) {
        charges.set(reviewer.modelId, cost);
        overage ||= exceeded;
      },
      ledger: store,
      revisionId: job.revisionId,
      diff,
      reviewers,
      model,
      prices: reviews.prices,
      deadline,
      now,
      limits,
      signal,
      guard,
    });
  } finally {
    // Preserve every known charge. Reserve the worst case only for missing measurements.
    const spent = reviewers.reduce((sum, r) =>
      sum + (charges.get(r.modelId) ?? estimateReviewCost(diff, [r], reviews.prices, limits, model)), 0);
    // If this settle never runs (the process died), the job's next run counts the reservation as spent.
    await store.settleJobSpend(job.id, reservation, Number(spent.toFixed(6)), overage);
  }
  const silent = outcomes.filter((r) => r.unavailable);
  // The errors are recorded, so the gate is closed meanwhile. A "fail" or an invalid reply is final whatever the
  // others say, so a repeat is worth it only if every reviewer that did answer passed.
  if (silent.length > 0 && outcomes.every((r) => r.unavailable || r.status === "pass")) {
    return { unavailable: `no answer from ${silent.map((r) => r.reviewer.family).join(", ")}` };
  }
  return "reviewed";
}

export async function runReviewJobs(deps: ReviewRunnerDeps, options: { now?: () => Date; limit?: number; budgetMs?: number } = {}): Promise<ReviewRunResult> {
  const now = options.now ?? (() => new Date());
  const start = now();
  const runDeadline = start.getTime() + (options.budgetMs ?? REVIEW_BUDGET_MS);
  const jobs = await deps.store.takeReviewJobs(start, new Date(start.getTime() + REVIEW_LEASE_MS), options.limit ?? 1);
  const result: ReviewRunResult = { reviewed: [], skipped: [], retried: [], dead: [], lost: [], deferred: [] };

  const log = deps.log ?? ((e) => console.log(JSON.stringify({ source: "review-jobs", ...e })));

  for (const job of jobs) {
    const startedAt = now().getTime();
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
    let attempts = job.attempts + 1;
    let outcome: "done" | { retryAt: Date; error: string } | { dead: string };
    let kind: ReviewOutcomeKind = "reviewed";
    try {
      kind = await beforeDeadline(reviewRevision(deps, job, deadline, now, controller.signal, guard), deadline, `review job ${job.id}`, now);
      if (typeof kind === "object" && "unavailable" in kind) {
        const wait = UNAVAILABLE_RETRY_MS[attempts - 1];
        outcome = wait === undefined || attempts >= MAX_ATTEMPTS ? { dead: kind.unavailable } : { retryAt: new Date(now().getTime() + wait), error: kind.unavailable };
      } else if (typeof kind === "object") {
        // Stopped by the budget or an invalid policy file, not a failure: wait and keep the attempt.
        // Waiting for keys starts the count again: GitHub errors in between must not add up over the days.
        attempts = kind.noAiKey ? 0 : job.attempts;
        outcome = { retryAt: kind.deferUntil, error: kind.reason };
      } else {
        outcome = "done";
      }
      if (kind !== "skipped") {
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
    const note = kind === "moved" ? "pr_moved" : typeof kind === "object" && "noAiKey" in kind ? "no_ai_key" : undefined;
    const recorded = await deps.store.finishReviewJob(job, attempts, outcome, note);
    if (recorded === "lost") result.lost.push(job.id);
    else if (recorded === "dead") result.dead.push(job.id);
    else if (recorded === "retry") (typeof kind === "object" && "deferUntil" in kind ? result.deferred : result.retried).push(job.id);
    else (kind === "skipped" ? result.skipped : result.reviewed).push(job.id);
    log({
      job: job.id,
      revision: job.revisionId,
      pr: job.prNumber,
      head: job.headSha.slice(0, 12),
      outcome: recorded === "retry" && typeof kind === "object" && "deferUntil" in kind ? "deferred" : recorded === "done" ? (kind === "skipped" ? "skipped" : "reviewed") : recorded,
      attempts,
      ms: now().getTime() - startedAt,
      ...(outcome === "done" ? {} : "dead" in outcome ? { error: outcome.dead } : { error: outcome.error, retryAt: outcome.retryAt.toISOString() }),
    });
    if (typeof kind === "object" && "noAiKey" in kind && job === jobs.at(-1) && now().getTime() - start.getTime() < KEEP_TAKING_MS) {
      const at = now();
      jobs.push(...(await deps.store.takeReviewJobs(at, new Date(at.getTime() + REVIEW_LEASE_MS), 1))); // this loop reaches it next
    }
  }
  return result;
}
