/**
 * Review one revision with every configured reviewer (T-008).
 *
 * Each reviewer gets one `model_review` attempt (source = its family, with its
 * model id; one more per backup tried, T-026), reviews every chunk in turn within the run's deadline, and the
 * attempt is finished with the combined result. Reviewers run in parallel.
 * The outcome only moves toward closed: any chunk failing fails the review,
 * any chunk erroring (or the deadline passing before the last chunk) errors
 * it, and a diff too large to review fails it with the reason. Nothing in
 * this file can turn a missing or partial review into a pass.
 */
import { INVALID_REPLY, type GateLedger } from "../ledger/store";
import { planChunks, DEFAULT_REVIEW_LIMITS, type ReviewLimits } from "./chunk";
import { costUsd, priceOf, type PriceTable } from "./cost";
import { reviewChunk, DEFAULT_CHUNK_TIMEOUT_MS, type ChunkReview } from "./reviewer";
import { candidatesOf, type ReviewFinding, type ReviewModel, type Reviewer, type TokenUsage } from "./types";

export const MAX_STORED_FINDINGS = 100;

export interface CombinedReview {
  status: "pass" | "fail" | "error";
  blockingCount: number;
  findings: ReviewFinding[];
  usage: TokenUsage;
  costUsd: number;
  errors: string[];
}

/** Fold chunk results: error beats fail beats pass; findings and usage add up. */
export function combineChunkReviews(results: ChunkReview[], price: { inputPerMillion: number; outputPerMillion: number }): CombinedReview {
  const usage = results.reduce((u, r) => ({ inputTokens: u.inputTokens + r.usage.inputTokens, outputTokens: u.outputTokens + r.usage.outputTokens }), { inputTokens: 0, outputTokens: 0 });
  const findings = results.flatMap((r) => r.findings);
  const errors = results.filter((r) => r.status === "error").map((r) => r.error ?? "review error");
  const status = results.length === 0 ? "error" : errors.length > 0 ? "error" : results.some((r) => r.status === "fail") ? "fail" : "pass";
  return {
    status,
    blockingCount: findings.filter((f) => f.blocking).length,
    findings: findings.slice(0, MAX_STORED_FINDINGS),
    usage,
    costUsd: costUsd(usage, price),
    errors: results.length === 0 ? ["no chunks were reviewed"] : errors,
  };
}

export interface ReviewRunOptions {
  ledger: GateLedger;
  /** Capture metering before any evidence write can fail. */
  onCharge?: (reviewer: Reviewer, cost: number, overage: boolean) => void;
  revisionId: number;
  diff: string;
  reviewers: Reviewer[];
  model: ReviewModel;
  prices: PriceTable;
  /** Epoch ms (on `now`'s clock) by which every chunk must be done. */
  deadline: number;
  now?: () => Date;
  limits?: ReviewLimits;
  chunkTimeoutMs?: number;
  signal?: AbortSignal;
  /** Throws if this run may no longer write (its job's deadline or lease is gone). */
  guard?: () => void;
}

export interface ReviewerOutcome extends CombinedReview {
  reviewer: Reviewer;
  evidenceId: number;
  attemptNum: number;
  /** No model of this reviewer gave an answer, so the review is worth repeating later. */
  unavailable: boolean;
}

/**
 * One reviewer's result. Its models are tried in order, and the next one starts only if the one before was
 * unavailable: any reply, even an invalid one, ends the review. Each try is its own attempt in the family's
 * stream, so the ledger shows which model was unavailable and which one reviewed, and only the last one counts.
 */
async function reviewOne(o: ReviewRunOptions, reviewer: Reviewer, budget: { breached: boolean }): Promise<ReviewerOutcome> {
  const now = o.now ?? (() => new Date());
  const candidates = candidatesOf(reviewer);
  let spent = 0;
  for (const [i, modelId] of candidates.entries()) {
    const outcome = await tryModel(o, { modelId, family: reviewer.family }, budget);
    spent = Number((spent + outcome.costUsd).toFixed(6));
    const last = i === candidates.length - 1 || !outcome.unavailable || budget.breached || now().getTime() >= o.deadline;
    if (last) o.onCharge?.(reviewer, spent, budget.breached);
    (o.guard ?? (() => {}))();
    await o.ledger.finishAttempt(outcome.evidenceId, {
      status: outcome.status,
      blockingCount: outcome.status === "error" ? Math.max(outcome.blockingCount, 1) : outcome.blockingCount,
      findings: [...outcome.findings, ...outcome.errors.map((error) => ({ severity: "high", file: null, line: null, title: outcome.unavailable ? "Reviewer unavailable" : "Review error", detail: error, blocking: true, ...(outcome.unavailable ? {} : INVALID_REPLY) }))],
      costUsd: outcome.costUsd,
    });
    if (last) return outcome;
  }
  throw new Error("a reviewer has at least one model");
}

/** Start one model's attempt and review every chunk with it. The caller finishes the attempt. */
async function tryModel(o: ReviewRunOptions, reviewer: Reviewer, budget: { breached: boolean }): Promise<ReviewerOutcome> {
  const now = o.now ?? (() => new Date());
  const guard = o.guard ?? (() => {});
  const price = priceOf(o.prices, reviewer.modelId);
  guard();
  const { evidenceId, attemptNum } = await o.ledger.startAttempt(o.revisionId, "model_review", reviewer.family, reviewer.modelId);

  const plan = planChunks(o.diff, o.limits ?? DEFAULT_REVIEW_LIMITS);
  let combined: CombinedReview;
  let unavailable = false;
  if (plan.kind === "too_large") {
    const finding: ReviewFinding = { severity: "high", file: null, line: null, title: "Too large to review", detail: plan.reason, blocking: true };
    combined = { status: "fail", blockingCount: 1, findings: [finding], usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, errors: [] };
  } else {
    const results: ChunkReview[] = [];
    for (const chunk of plan.chunks) {
      if (budget.breached) {
        results.push({ status: "error", summary: "", findings: [], usage: { inputTokens: 0, outputTokens: 0 }, error: "Review stopped after token overage" });
        break;
      }
      const remaining = o.deadline - now().getTime();
      if (remaining <= 0) {
        results.push({ status: "error", summary: "", findings: [], usage: { inputTokens: 0, outputTokens: 0 }, error: `review incomplete: ${plan.chunks.length - chunk.index} of ${plan.chunks.length} parts not reviewed before the deadline` });
        break;
      }
      const result = await reviewChunk(o.model, reviewer, chunk, {
        chunkCount: plan.chunks.length,
        timeoutMs: Math.min(o.chunkTimeoutMs ?? o.model.timeoutMs?.(reviewer.modelId) ?? DEFAULT_CHUNK_TIMEOUT_MS, remaining),
        signal: o.signal,
      });
      results.push(result);
      unavailable = result.unavailable === true;
      if (result.overage) budget.breached = true;
      if (result.status === "error") break; // the review can't pass now; stop spending
    }
    combined = combineChunkReviews(results, price);
    if (results.some((r) => r.status === "fail")) {
      // A "fail" on any part is this model's verdict, whatever went wrong later, so no backup or repeat run may replace it.
      unavailable = false;
      combined.status = "fail";
    }
  }

  return { ...combined, reviewer, evidenceId, attemptNum, unavailable };
}

/** Review the revision with every reviewer in parallel; each records its own attempt. */
export async function runModelReviews(options: ReviewRunOptions): Promise<ReviewerOutcome[]> {
  if (options.reviewers.length === 0) throw new Error("no reviewers configured");
  const budget = { breached: false };
  // A failed evidence write must not settle the job while other calls are still billable.
  const settled = await Promise.allSettled(options.reviewers.map(reviewer => reviewOne(options, reviewer, budget)));
  return settled.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}
