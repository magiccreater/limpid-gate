/**
 * Server-side storage for webhook idempotency and reconcile jobs (T-006).
 *
 * A reconcile job says only "reconcile this PR". Running it reads GitHub's
 * current state and decides then, so no stored verdict can go stale, and
 * running a job twice is harmless. Two runs at once are not: a lease (held by
 * a token) keeps a job with one runner, and enqueueing never ends a lease. An
 * event that arrives during a run marks the job to run again, so "done" always
 * means a run that started after every event for that PR. `MemoryLedgerStore` is for unit tests;
 * `PostgresLedgerStore` runs over a `service_role` Data API client.
 */
import { randomUUID } from "node:crypto";
import type { createClient } from "@aws-amplifygen3/backend-client-js";
import type { Evidence, EvidenceKind, EvidenceStatus, GateResult } from "../contracts";
import { modelFamilyOf } from "../models/registry";

export type DeliveryClaim =
  | { kind: "new"; attempts: 1 }
  /** Seen before but not processed (crashed, failed, or a GitHub redelivery): process again. */
  | { kind: "retry"; attempts: number }
  /** Already processed: do nothing. */
  | { kind: "duplicate"; attempts: number };

export interface PrRef {
  githubInstallationId: number;
  owner: string;
  repo: string;
  prNumber: number;
}

export interface ReconcileJob extends PrRef {
  id: number;
  attempts: number;
  /** The lease this caller holds: finishJob records only while it still matches. */
  leaseToken: string;
  /** When the lease ends; another runner can take the job from then on. */
  leaseUntil: Date;
}

export type JobOutcome = "done" | { retryAt: Date; error: string } | { dead: string };
/**
 * lost: another runner holds the job now, nothing recorded. rerun: the run
 * succeeded but an event arrived during it, so the job is pending and due now.
 */
export type FinishResult = "done" | "rerun" | "retry" | "dead" | "lost";

/** Identifies a revision: (PR, head SHA, base SHA, policy version) plus what's needed to create its parents. */
export interface RevisionInput {
  githubInstallationId: number;
  /** The installation's account (the repo owner). */
  accountLogin: string;
  githubRepoId: number;
  /** "owner/repo" */
  fullName: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  policyVersion: string;
}

export interface CiRunInput {
  /** The check's name (the evidence source). */
  source: string;
  producerAppId: number;
  /** GitHub's check-run id: a re-run always has a higher one. */
  checkRunId: number;
  status: EvidenceStatus;
}

export interface AttemptResult {
  status: "pass" | "fail" | "error";
  blockingCount: number;
  findings?: unknown[];
  costUsd?: number;
}

/** One consistent read of a revision: everything an evaluation needs. */
export interface RevisionSnapshot {
  /** The PR's ledger version; any evidence or sign-off change bumps it. */
  version: number;
  /** Whether this revision is the PR's current one. */
  current: boolean;
  signedOff: boolean;
  evidence: Evidence[];
}

/** stale: the ledger changed since the snapshot, or the revision isn't current. Nothing is appended. */
export type DecisionWrite = "appended" | "unchanged" | "stale";

export interface SignoffRecord {
  githubLogin: string | null;
  signedAt: string;
}

export interface CurrentRevision {
  revisionId: number;
  /** "owner/repo" as the ledger knows it. */
  fullName: string;
  headSha: string;
  baseSha: string;
  policyVersion: string;
  signoffs: SignoffRecord[];
}

/** The ledger side of the gate (T-007): revisions, server-numbered attempts, decisions. */
export interface GateLedger {
  /**
   * Upserts the installation, repo and PR, makes the revision the PR's current one (creating it if new)
   * and returns it. `eligibleSince` is null when it's the PR's first revision for this head (every CI run
   * on the head can count); otherwise only runs started at or after that time can count, because the
   * base or the policy changed under the same head.
   */
  syncRevision(input: RevisionInput): Promise<{ revisionId: number; prId: number; eligibleSince: Date | null }>;
  /**
   * One evidence attempt per check run of the check (producer, name). A new run gets the next attempt number;
   * one older than a run already recorded for that check is stored with counts = false. A known run's status only moves forward.
   */
  recordCiRun(revisionId: number, run: CiRunInput): Promise<{ evidenceId: number; attemptNum: number; counts: boolean }>;
  /** Starts the next attempt of a scan or model review, as running. */
  startAttempt(revisionId: number, kind: Exclude<EvidenceKind, "ci_check">, source: string, modelId?: string | null): Promise<{ evidenceId: number; attemptNum: number }>;
  /** Records an attempt's result; "final" if it already had one (nothing changes). */
  finishAttempt(evidenceId: number, result: AttemptResult): Promise<"recorded" | "final">;
  /** Evidence, sign-off and version in one read. Model families come from the server-side registry, never from the row. */
  snapshot(revisionId: number): Promise<RevisionSnapshot>;
  /** The model-review attempts whose reply was invalid. Unlike a reviewer that never answered, those aren't asked again. */
  invalidReviews(revisionId: number): Promise<{ source: string; attemptNum: number }[]>;
  /** The model-review attempts that only say the repository has no usable AI keys (T-029). */
  keylessReviews(revisionId: number): Promise<{ source: string; attemptNum: number }[]>;
  /** Appends the decision evaluated from the snapshot at `version`, unless it's stale or unchanged. */
  recordDecision(revisionId: number, version: number, result: GateResult): Promise<DecisionWrite>;
}

/** A leased "scan and review revision R" job, with what its runner needs to fetch the diff (T-008b). */
export interface ReviewJob {
  id: number;
  revisionId: number;
  attempts: number;
  leaseToken: string;
  leaseUntil: Date;
  /** The ledger's installation row id (budget key). */
  installationId: number;
  githubInstallationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
}

/** no_ai_key: the job waits for its repository's keys. pr_moved: GitHub no longer shows its revision in an open PR. */
export type ReviewJobNote = "no_ai_key" | "pr_moved";

/** The review queue and the daily review budget (T-008b). */
export interface ReviewQueue {
  /**
   * Queues a review of the revision, which the caller has just seen open; returns the job id. At most one job per
   * revision, ever: one that ended without a final answer while its PR was closed or moved is queued again.
   */
  enqueueReview(revisionId: number): Promise<number>;
  /** Leases due jobs, the one due first first. Jobs that wait for AI keys, or that a saved key made due, come after all others (T-029). */
  takeReviewJobs(now: Date, leaseUntil: Date, limit: number): Promise<ReviewJob[]>;
  /**
   * Records the outcome only if the caller still holds the lease. If one of the repository's keys was saved during
   * the run and there is no final answer yet, the job is due again at once, with all its attempts: "retry".
   */
  finishReviewJob(job: ReviewJob, attempts: number, outcome: JobOutcome, note?: ReviewJobNote): Promise<"done" | "retry" | "dead" | "lost">;
  /** Reserves `amountUsd` of the installation's spend on `day` (YYYY-MM-DD) if it stays within `capUsd`. */
  reserveReviewBudget(installationId: number, day: string, amountUsd: number, capUsd: number): Promise<boolean>;
  /** Releases a reservation and records the actual cost. */
  settleReviewSpend(installationId: number, day: string, reservedUsd: number, actualUsd: number): Promise<void>;
  /**
   * Reserves `amountUsd` for the leased job under the cap and records the reservation on the job; returns its id,
   * or null over the cap. A reservation the job still holds (its last run died) is counted as spent first.
   */
  reserveJobBudget(job: ReviewJob, day: string, amountUsd: number, capUsd: number): Promise<string | null>;
  /**
   * After a refused reservation: true if the amount fits once running reviews (live leases) release what they
   * reserved; false if the day's spend, plus what dead runs still hold, leaves no room for it.
   */
  budgetFreesSoon(installationId: number, day: string, amountUsd: number, capUsd: number, now: Date): Promise<boolean>;
  /** Settles that reservation with the actual cost, at most once; false if it was already settled or spent. */
  settleJobSpend(jobId: number, reservationId: string, actualUsd: number, overage?: boolean): Promise<boolean>;
}

/** A repository under one installation, by GitHub's ids: names can be changed and reused. */
export interface RepoId {
  githubInstallationId: number;
  githubRepoId: number;
}

/** Repositories' own AI keys (T-029), always encrypted: see ai-keys/vault.ts. */
export interface AiKeyStore {
  aiKeys(repo: RepoId): Promise<{ service: string; sealed: string; savedAt: string }[]>;
  /**
   * Saves or replaces the repository's key for one service, and in the same step makes the review jobs it may
   * unblock due now with 0 attempts: those of open PRs' current revisions without a final answer. A running job
   * keeps its lease and runs again after it.
   */
  saveAiKey(repo: RepoId, service: string, sealed: string): Promise<void>;
  /** Deleting a key that isn't there is fine. */
  deleteAiKey(repo: RepoId, service: string): Promise<void>;
  /** Deletes the keys of these repositories, which left the installation; of all of them if `githubRepoIds` is left out. */
  deleteInstallationKeys(githubInstallationId: number, githubRepoIds?: number[]): Promise<void>;
}

export interface LedgerStore extends GateLedger, ReviewQueue, AiKeyStore {
  claimDelivery(deliveryId: string, event: string): Promise<DeliveryClaim>;
  /** Never downgrades a processed delivery to failed. */
  finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }): Promise<void>;
  /**
   * Reuses the PR's pending job or creates one. A job waiting on backoff is made
   * due now; a leased job keeps its lease and is marked to run again.
   */
  enqueueReconcile(pr: PrRef): Promise<number>;
  /** When the PR's pending job is next due, or null if it has none. */
  retryAt(pr: PrRef): Promise<Date | null>;
  /** Queues up to `limit` open PRs with no pending job and none finished since `before`. Returns how many. */
  enqueueRechecks(before: Date, limit: number): Promise<number>;
  /** Records that GitHub shows the PR closed, so it is no longer re-checked. syncRevision opens it again. */
  closePull(githubInstallationId: number, githubRepoId: number, prNumber: number): Promise<void>;
  /** The PR was closed: once enqueueReview sees its current revision open again, a job that ended without a final answer runs again. closePull does this too. */
  requeueOnOpen(githubInstallationId: number, githubRepoId: number, prNumber: number): Promise<void>;
  /**
   * Leases pending jobs that are due and not leased (or whose lease has
   * expired), only `ids` when given. A parallel run skips them.
   */
  takeDue(now: Date, leaseUntil: Date, limit: number, ids?: number[]): Promise<ReconcileJob[]>;
  /** Records the outcome only if the caller still holds the lease. */
  finishJob(job: ReconcileJob, attempts: number, outcome: JobOutcome): Promise<FinishResult>;
  /** The job's status now, or null if there's no such job. */
  jobStatus(id: number): Promise<"pending" | "done" | "dead" | null>;
  /** The PR's current revision without changing anything, or null if the ledger doesn't know the PR (T-013b). */
  currentRevision(githubInstallationId: number, githubRepoId: number, prNumber: number): Promise<CurrentRevision | null>;
  /** Records a sign-off evaluated from the snapshot at `version`. stale: something changed since, nothing written. */
  signOff(revisionId: number, version: number, by: { userId: string; githubUserId: number; githubLogin: string }): Promise<"signed" | "already" | "stale">;
}

const MAX_ERROR = 500;
export const clip = (s: string) => (s.length > MAX_ERROR ? `${s.slice(0, MAX_ERROR)}…` : s);

// ---------- in memory (tests) ----------

interface MemDelivery {
  event: string;
  status: "received" | "processed" | "failed";
  attempts: number;
  lastError: string | null;
}
interface MemJob extends PrRef {
  id: number;
  status: "pending" | "done" | "dead";
  attempts: number;
  nextAttemptAt: Date;
  leaseUntil: Date | null;
  leaseToken: string | null;
  rerun: boolean;
  lastError: string | null;
  finishedAt: Date | null;
}

/** Marks a finding the server wrote for an invalid reply. Never a title: models write those, but can't add a field (parse.ts). */
export const INVALID_REPLY = { invalidReply: true } as const;

/** Marks the error of a review that wasn't asked for, because the repository has no usable AI keys. Not final, unlike INVALID_REPLY. */
export const NO_AI_KEY = { noAiKey: true } as const;

const isMarked = (findings: unknown, mark: "invalidReply" | "noAiKey") => Array.isArray(findings) && findings.some((f) => (f as Record<string, unknown> | null)?.[mark] === true);

interface MemEvidence {
  findings?: unknown;
  id: number;
  revisionId: number;
  kind: EvidenceKind;
  source: string;
  producerAppId: number | null;
  modelId: string | null;
  attemptNum: number;
  status: EvidenceStatus;
  blockingCount: number;
  externalId: string | null;
  counts: boolean;
}

const FINAL: EvidenceStatus[] = ["pass", "fail", "error"];

/** The registry decides a model review's family; a row's own claim is never trusted. */
function toEvidence(e: { kind: EvidenceKind; source: string; producerAppId: number | null; modelId: string | null; attemptNum: number; status: EvidenceStatus; blockingCount: number; counts: boolean }): Evidence {
  return {
    kind: e.kind,
    source: e.source,
    producerAppId: e.kind === "ci_check" ? e.producerAppId : null,
    attemptNum: e.attemptNum,
    status: e.status,
    blockingCount: e.blockingCount,
    modelFamily: e.kind === "model_review" && e.modelId ? modelFamilyOf(e.modelId) : null,
    modelId: e.kind === "model_review" ? e.modelId : null,
    counts: e.counts,
  };
}

export class MemoryLedgerStore implements LedgerStore {
  deliveries = new Map<string, MemDelivery>();
  jobs: MemJob[] = [];
  prs = new Map<string, { id: number; version: number; currentRevision: number | null; createdAt: Date; closed?: boolean }>();
  revisions: (RevisionInput & { id: number; prId: number; createdAt: Date })[] = [];
  evidence: MemEvidence[] = [];
  decisions: { revisionId: number; decision: GateResult["decision"]; reasons: string[] }[] = [];
  signoffs: { revisionId: number; userId: string; githubLogin: string | null; signedAt: string }[] = [];
  /** The clock that stamps revisions (the database's now() in Postgres). */
  clock: () => Date = () => new Date();
  private nextId = 1;
  private nextRow = 1;

  private prOf(revisionId: number) {
    const rev = this.revisions.find((r) => r.id === revisionId);
    if (!rev) throw new Error(`no revision ${revisionId}`);
    return [...this.prs.values()].find((p) => p.id === rev.prId)!;
  }

  /** Like the Postgres triggers: any evidence or sign-off change bumps the PR's ledger version. */
  private bump(revisionId: number) {
    this.prOf(revisionId).version++;
  }

  async syncRevision(input: RevisionInput) {
    const prKey = `${input.githubInstallationId}:${input.githubRepoId}:${input.prNumber}`;
    if (!this.prs.has(prKey)) this.prs.set(prKey, { id: this.nextRow++, version: 0, currentRevision: null, createdAt: this.clock() });
    const pr = this.prs.get(prKey)!;
    // Reuse the current revision only if it is this tuple; a tuple that was current before gets a new generation,
    // so its old evidence and sign-offs don't come back.
    const current = this.revisions.find((r) => r.id === pr.currentRevision);
    let rev =
      current && current.headSha === input.headSha && current.baseSha === input.baseSha && current.policyVersion === input.policyVersion ? current : undefined;
    if (!rev) {
      rev = { ...input, id: this.nextRow++, prId: pr.id, createdAt: this.clock() };
      this.revisions.push(rev);
    }
    pr.currentRevision = rev.id;
    pr.closed = false;
    const earlier = this.revisions.some((r) => r.prId === pr.id && r.headSha === input.headSha && r.id < rev!.id);
    return { revisionId: rev.id, prId: pr.id, eligibleSince: earlier ? rev.createdAt : null };
  }

  async recordCiRun(revisionId: number, run: CiRunInput) {
    const ofCheck = this.evidence.filter(
      (e) => e.revisionId === revisionId && e.kind === "ci_check" && e.source === run.source && e.producerAppId === run.producerAppId,
    );
    const known = ofCheck.find((e) => e.externalId === String(run.checkRunId));
    if (known) {
      if (!FINAL.includes(known.status) && known.status !== run.status && !(known.status === "running" && run.status === "pending")) {
        known.status = run.status;
        this.bump(revisionId);
      }
      return { evidenceId: known.id, attemptNum: known.attemptNum, counts: known.counts };
    }
    const newest = ofCheck.reduce((max, e) => Math.max(max, Number(e.externalId)), -Infinity);
    const row: MemEvidence = {
      id: this.nextRow++,
      revisionId,
      kind: "ci_check",
      source: run.source,
      producerAppId: run.producerAppId,
      modelId: null,
      attemptNum: ofCheck.reduce((max, e) => Math.max(max, e.attemptNum), 0) + 1,
      status: run.status,
      blockingCount: 0,
      externalId: String(run.checkRunId),
      counts: ofCheck.length === 0 || run.checkRunId > newest,
    };
    this.evidence.push(row);
    this.bump(revisionId);
    return { evidenceId: row.id, attemptNum: row.attemptNum, counts: row.counts };
  }

  async startAttempt(revisionId: number, kind: Exclude<EvidenceKind, "ci_check">, source: string, modelId: string | null = null) {
    const last = this.evidence.filter((e) => e.revisionId === revisionId && e.kind === kind && e.source === source).reduce((max, e) => Math.max(max, e.attemptNum), 0);
    const row: MemEvidence = { id: this.nextRow++, revisionId, kind, source, producerAppId: null, modelId, attemptNum: last + 1, status: "running", blockingCount: 0, externalId: null, counts: true };
    this.evidence.push(row);
    this.bump(revisionId);
    return { evidenceId: row.id, attemptNum: row.attemptNum };
  }

  async finishAttempt(evidenceId: number, result: AttemptResult) {
    const e = this.evidence.find((x) => x.id === evidenceId);
    if (!e) throw new Error(`no evidence ${evidenceId}`);
    if (FINAL.includes(e.status)) return "final" as const;
    e.status = result.status;
    e.blockingCount = result.blockingCount;
    e.findings = result.findings;
    this.bump(e.revisionId);
    return "recorded" as const;
  }

  private markedReviews(revisionId: number, mark: "invalidReply" | "noAiKey") {
    return this.evidence
      .filter((e) => e.revisionId === revisionId && e.kind === "model_review" && e.status === "error" && isMarked(e.findings, mark))
      .map(({ source, attemptNum }) => ({ source, attemptNum }));
  }

  async invalidReviews(revisionId: number) {
    return this.markedReviews(revisionId, "invalidReply");
  }

  async keylessReviews(revisionId: number) {
    return this.markedReviews(revisionId, "noAiKey");
  }

  keys = new Map<string, { service: string; sealed: string; savedAt: string }>();

  async aiKeys(repo: RepoId) {
    const prefix = `${repo.githubInstallationId}:${repo.githubRepoId}:`;
    return [...this.keys].filter(([k]) => k.startsWith(prefix)).map(([, row]) => ({ ...row }));
  }

  async saveAiKey(repo: RepoId, service: string, sealed: string) {
    const prefix = `${repo.githubInstallationId}:${repo.githubRepoId}:`;
    this.keys.set(prefix + service, { service, sealed, savedAt: this.clock().toISOString() });
    const current = [...this.prs].filter(([k, pr]) => k.startsWith(prefix) && !pr.closed).map(([, pr]) => pr.currentRevision);
    for (const j of this.reviewJobs) {
      if (!current.includes(j.revisionId) || !this.unanswered(j.revisionId, j.status)) continue;
      if (j.leaseToken) Object.assign(j, { rerun: true, attempts: 0, waitsForKeys: true, requeueOnOpen: false });
      else this.requeue(j, true);
    }
  }

  /** Like limpid_review_unanswered: whether running the job again could still change something. */
  private unanswered(revisionId: number, status: "pending" | "retry" | "done" | "dead") {
    const reviews = this.evidence.filter((e) => e.revisionId === revisionId && e.kind === "model_review" && e.counts);
    if (reviews.some((e) => e.status === "fail" || (e.status === "error" && isMarked(e.findings, "invalidReply")))) return false;
    const latest = new Map(reviews.sort((a, b) => a.attemptNum - b.attemptNum).map((e) => [e.source, e.status]));
    return status !== "done" || latest.size === 0 || [...latest.values()].some((s) => s !== "pass");
  }

  private requeue(j: MemoryLedgerStore["reviewJobs"][number], last = false) {
    Object.assign(j, { status: "pending", attempts: 0, nextAttemptAt: this.clock(), waitsForKeys: last, rerun: false, requeueOnOpen: false });
  }

  async deleteInstallationKeys(githubInstallationId: number, githubRepoIds?: number[]) {
    for (const k of this.keys.keys()) {
      const [installation, repo] = k.split(":").map(Number);
      if (installation === githubInstallationId && (!githubRepoIds || githubRepoIds.includes(repo))) this.keys.delete(k);
    }
  }

  async deleteAiKey(repo: RepoId, service: string) {
    this.keys.delete(`${repo.githubInstallationId}:${repo.githubRepoId}:${service}`);
  }

  async currentRevision(githubInstallationId: number, githubRepoId: number, prNumber: number): Promise<CurrentRevision | null> {
    const pr = this.prs.get(`${githubInstallationId}:${githubRepoId}:${prNumber}`);
    const rev = this.revisions.find((r) => r.id === pr?.currentRevision);
    if (!rev) return null;
    const signoffs = this.signoffs.filter((s) => s.revisionId === rev.id).map(({ githubLogin, signedAt }) => ({ githubLogin, signedAt }));
    return { revisionId: rev.id, fullName: rev.fullName, headSha: rev.headSha, baseSha: rev.baseSha, policyVersion: rev.policyVersion, signoffs };
  }

  async signOff(revisionId: number, version: number, by: { userId: string; githubUserId: number; githubLogin: string }) {
    const pr = this.prOf(revisionId);
    if (pr.currentRevision !== revisionId) return "stale" as const;
    if (this.signoffs.some((s) => s.revisionId === revisionId && s.userId === by.userId)) return "already" as const;
    if (pr.version !== version) return "stale" as const;
    this.signoffs.push({ revisionId, userId: by.userId, githubLogin: by.githubLogin, signedAt: this.clock().toISOString() });
    this.bump(revisionId);
    return "signed" as const;
  }

  async snapshot(revisionId: number): Promise<RevisionSnapshot> {
    const pr = this.prOf(revisionId);
    return {
      version: pr.version,
      current: pr.currentRevision === revisionId,
      signedOff: this.signoffs.some((x) => x.revisionId === revisionId),
      evidence: this.evidence.filter((e) => e.revisionId === revisionId).map(toEvidence),
    };
  }

  async recordDecision(revisionId: number, version: number, result: GateResult): Promise<DecisionWrite> {
    const pr = this.prOf(revisionId);
    if (pr.currentRevision !== revisionId || pr.version !== version) return "stale";
    const last = this.decisions.filter((d) => d.revisionId === revisionId).at(-1);
    if (last && last.decision === result.decision && JSON.stringify(last.reasons) === JSON.stringify(result.reasons)) return "unchanged";
    this.decisions.push({ revisionId, decision: result.decision, reasons: [...result.reasons] });
    return "appended";
  }

  reviewJobs: {
    id: number;
    revisionId: number;
    status: "pending" | "done" | "dead";
    attempts: number;
    nextAttemptAt: Date;
    leaseUntil: Date | null;
    leaseToken: string | null;
    lastError: string | null;
    reservation?: { id: string; usd: number; key: string } | null;
    /** The columns of the same names, see 20261231020000_review_queue_waits.sql. */
    waitsForKeys?: boolean;
    rerun?: boolean;
    requeueOnOpen?: boolean;
  }[] = [];
  spend = new Map<string, { overage?: boolean; costUsd: number; reservedUsd: number; reviews: number }>();
  /** The installation row id per GitHub installation id, as Postgres assigns them. */
  private installationIds = new Map<number, number>();

  async enqueueReview(revisionId: number) {
    const existing = this.reviewJobs.find((j) => j.revisionId === revisionId);
    if (existing) {
      if (existing.requeueOnOpen && existing.status !== "pending" && this.unanswered(revisionId, existing.status)) this.requeue(existing);
      existing.requeueOnOpen = false;
      return existing.id;
    }
    const id = this.nextRow++;
    this.reviewJobs.push({ id, revisionId, status: "pending", attempts: 0, nextAttemptAt: new Date(0), leaseUntil: null, leaseToken: null, lastError: null });
    return id;
  }

  async takeReviewJobs(now: Date, leaseUntil: Date, limit: number): Promise<ReviewJob[]> {
    const due = this.reviewJobs
      .filter((j) => j.status === "pending" && j.nextAttemptAt <= now && (!j.leaseUntil || j.leaseUntil <= now))
      .sort((a, b) => Number(a.waitsForKeys ?? false) - Number(b.waitsForKeys ?? false) || a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id - b.id)
      .slice(0, limit);
    return due.map((j) => {
      j.leaseUntil = leaseUntil;
      j.leaseToken = randomUUID();
      j.rerun = false;
      const rev = this.revisions.find((r) => r.id === j.revisionId)!;
      if (!this.installationIds.has(rev.githubInstallationId)) this.installationIds.set(rev.githubInstallationId, this.installationIds.size + 1);
      const [owner, repo] = rev.fullName.split("/");
      return {
        id: j.id,
        revisionId: j.revisionId,
        attempts: j.attempts,
        leaseToken: j.leaseToken,
        leaseUntil,
        installationId: this.installationIds.get(rev.githubInstallationId)!,
        githubInstallationId: rev.githubInstallationId,
        owner,
        repo,
        prNumber: rev.prNumber,
        headSha: rev.headSha,
        baseSha: rev.baseSha,
      };
    });
  }

  async finishReviewJob(job: ReviewJob, attempts: number, outcome: JobOutcome, note?: ReviewJobNote) {
    const j = this.reviewJobs.find((x) => x.id === job.id);
    if (!j || j.status !== "pending" || j.leaseToken !== job.leaseToken) return "lost" as const;
    j.leaseUntil = null;
    j.leaseToken = null;
    if (j.rerun && note !== "pr_moved" && this.unanswered(j.revisionId, outcome === "done" ? "done" : "retry")) {
      j.lastError = outcome === "done" ? null : clip("dead" in outcome ? outcome.dead : outcome.error);
      this.requeue(j, true);
      return "retry" as const;
    }
    j.rerun = false;
    j.waitsForKeys = note === "no_ai_key";
    if (note === "pr_moved") j.requeueOnOpen = true;
    j.attempts = attempts;
    if (outcome === "done") {
      j.status = "done";
      j.lastError = null;
      return "done" as const;
    }
    if ("dead" in outcome) {
      j.status = "dead";
      j.lastError = clip(outcome.dead);
      return "dead" as const;
    }
    j.nextAttemptAt = outcome.retryAt;
    j.lastError = clip(outcome.error);
    return "retry" as const;
  }

  async reserveReviewBudget(installationId: number, day: string, amountUsd: number, capUsd: number) {
    const key = `${installationId}:${day}`;
    const s = this.spend.get(key) ?? { costUsd: 0, reservedUsd: 0, reviews: 0 };
    this.spend.set(key, s);
    if (s.overage || s.costUsd + s.reservedUsd + amountUsd > capUsd) return false;
    s.reservedUsd += amountUsd;
    return true;
  }

  async settleReviewSpend(installationId: number, day: string, reservedUsd: number, actualUsd: number) {
    const s = this.spend.get(`${installationId}:${day}`);
    if (!s) return;
    s.reservedUsd = Math.max(s.reservedUsd - reservedUsd, 0);
    s.costUsd += actualUsd;
    if (Number(actualUsd.toFixed(6)) > reservedUsd) s.overage = true;
    s.reviews += 1;
  }

  private releaseReservation(j: MemoryLedgerStore["reviewJobs"][number], actualUsd: number) {
    const r = j.reservation!;
    const s = this.spend.get(r.key)!;
    s.reservedUsd = Math.max(s.reservedUsd - r.usd, 0);
    s.costUsd += actualUsd;
    if (Number(actualUsd.toFixed(6)) > r.usd) s.overage = true;
    s.reviews += 1;
    j.reservation = null;
  }

  async reserveJobBudget(job: ReviewJob, day: string, amountUsd: number, capUsd: number) {
    const j = this.reviewJobs.find((x) => x.id === job.id);
    if (!j || j.status !== "pending" || j.leaseToken !== job.leaseToken) throw new Error(`review job ${job.id} is not leased by this runner`);
    if (j.reservation) this.releaseReservation(j, j.reservation.usd); // a dead run's reservation counts as spent
    const key = `${job.installationId}:${day}`;
    if (!(await this.reserveReviewBudget(job.installationId, day, amountUsd, capUsd))) return null;
    j.reservation = { id: randomUUID(), usd: amountUsd, key };
    return j.reservation.id;
  }

  async budgetFreesSoon(installationId: number, day: string, amountUsd: number, capUsd: number, now: Date) {
    const key = `${installationId}:${day}`;
    const s = this.spend.get(key);
    if (!s || s.overage) return false;
    const live = this.reviewJobs.reduce((sum, j) => sum + (j.reservation?.key === key && j.leaseUntil !== null && j.leaseUntil > now ? j.reservation.usd : 0), 0);
    return s.costUsd + Math.max(s.reservedUsd - live, 0) + amountUsd <= capUsd;
  }

  async settleJobSpend(jobId: number, reservationId: string, actualUsd: number, overage = false) {
    const j = this.reviewJobs.find((x) => x.id === jobId);
    if (!j?.reservation || j.reservation.id !== reservationId) return false;
    if (overage) this.spend.get(j.reservation.key)!.overage = true;
    this.releaseReservation(j, actualUsd);
    return true;
  }

  async claimDelivery(deliveryId: string, event: string): Promise<DeliveryClaim> {
    const d = this.deliveries.get(deliveryId);
    if (!d) {
      this.deliveries.set(deliveryId, { event, status: "received", attempts: 1, lastError: null });
      return { kind: "new", attempts: 1 };
    }
    if (d.status === "processed") return { kind: "duplicate", attempts: d.attempts };
    d.attempts += 1;
    d.status = "received";
    d.lastError = null;
    return { kind: "retry", attempts: d.attempts };
  }

  async finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }) {
    const d = this.deliveries.get(deliveryId);
    if (!d) throw new Error(`unknown delivery ${deliveryId}`);
    if (result.ok) {
      d.status = "processed";
      d.lastError = null;
    } else if (d.status !== "processed") {
      d.status = "failed";
      d.lastError = clip(result.error);
    }
  }

  async enqueueReconcile(pr: PrRef) {
    const same = (j: MemJob) =>
      j.status === "pending" && j.githubInstallationId === pr.githubInstallationId && j.owner === pr.owner && j.repo === pr.repo && j.prNumber === pr.prNumber;
    const existing = this.jobs.find(same);
    if (existing) {
      if (existing.nextAttemptAt > new Date()) existing.nextAttemptAt = new Date();
      if (existing.leaseToken) existing.rerun = true;
      return existing.id;
    }
    const id = this.nextId++;
    this.jobs.push({ ...pr, id, status: "pending", attempts: 0, nextAttemptAt: new Date(0), leaseUntil: null, leaseToken: null, rerun: false, lastError: null, finishedAt: null });
    return id;
  }

  async retryAt(pr: PrRef) {
    const job = this.jobs.find(
      (j) => j.status === "pending" && j.githubInstallationId === pr.githubInstallationId && j.owner === pr.owner && j.repo === pr.repo && j.prNumber === pr.prNumber,
    );
    return job?.nextAttemptAt ?? null;
  }

  async enqueueRechecks(before: Date, limit: number) {
    const due = [...this.prs.values()].flatMap((p) => {
      const rev = this.revisions.find((r) => r.id === p.currentRevision);
      if (!rev || p.closed) return [];
      const [owner, repo] = rev.fullName.split("/");
      const jobs = this.jobs.filter((j) => j.githubInstallationId === rev.githubInstallationId && j.owner === owner && j.repo === repo && j.prNumber === rev.prNumber);
      const finished = jobs.flatMap((j) => (j.finishedAt ? [j.finishedAt.getTime()] : []));
      const last = finished.length ? Math.max(...finished) : p.createdAt.getTime();
      if (jobs.some((j) => j.status === "pending") || last >= before.getTime()) return [];
      return [{ last, pr: { githubInstallationId: rev.githubInstallationId, owner, repo, prNumber: rev.prNumber } }];
    });
    due.sort((a, b) => a.last - b.last);
    const names = new Map(due.map((d) => [`${d.pr.githubInstallationId}:${d.pr.owner}/${d.pr.repo}#${d.pr.prNumber}`, d.pr]));
    const queued = [...names.values()].slice(0, Math.max(0, limit));
    for (const pr of queued) await this.enqueueReconcile(pr);
    return queued.length;
  }

  async closePull(githubInstallationId: number, githubRepoId: number, prNumber: number) {
    const pr = this.prs.get(`${githubInstallationId}:${githubRepoId}:${prNumber}`);
    if (!pr) return;
    pr.closed = true;
    await this.requeueOnOpen(githubInstallationId, githubRepoId, prNumber);
  }

  async requeueOnOpen(githubInstallationId: number, githubRepoId: number, prNumber: number) {
    const pr = this.prs.get(`${githubInstallationId}:${githubRepoId}:${prNumber}`);
    const job = pr && this.reviewJobs.find((j) => j.revisionId === pr.currentRevision);
    if (job) job.requeueOnOpen = true;
  }

  async takeDue(now: Date, leaseUntil: Date, limit: number, ids?: number[]) {
    const due = this.jobs
      .filter((j) => j.status === "pending" && j.nextAttemptAt <= now && (!j.leaseUntil || j.leaseUntil <= now) && (!ids || ids.includes(j.id)))
      .sort((a, b) => a.id - b.id)
      .slice(0, limit);
    return due.map((j) => {
      j.leaseUntil = leaseUntil;
      j.leaseToken = randomUUID();
      j.rerun = false;
      return {
        id: j.id,
        githubInstallationId: j.githubInstallationId,
        owner: j.owner,
        repo: j.repo,
        prNumber: j.prNumber,
        attempts: j.attempts,
        leaseToken: j.leaseToken,
        leaseUntil,
      };
    });
  }

  async finishJob(job: ReconcileJob, attempts: number, outcome: JobOutcome): Promise<FinishResult> {
    const j = this.jobs.find((x) => x.id === job.id);
    if (!j || j.status !== "pending" || j.leaseToken !== job.leaseToken) return "lost";
    j.leaseUntil = null;
    j.leaseToken = null;
    if (outcome === "done" && j.rerun) {
      j.rerun = false;
      j.attempts = 0;
      j.nextAttemptAt = new Date();
      j.lastError = null;
      return "rerun";
    }
    j.attempts = attempts;
    if (outcome === "done") {
      j.status = "done";
      j.finishedAt = new Date();
      j.lastError = null;
      return "done";
    }
    if ("dead" in outcome) {
      j.status = "dead";
      j.finishedAt = new Date();
      j.lastError = clip(outcome.dead);
      return "dead";
    }
    j.rerun = false;
    j.nextAttemptAt = outcome.retryAt;
    j.lastError = clip(outcome.error);
    return "retry";
  }

  async jobStatus(id: number) {
    return this.jobs.find((j) => j.id === id)?.status ?? null;
  }
}

// ---------- Postgres through the Data API (service_role) ----------

type Client = ReturnType<typeof createClient>;
type Err = { code?: string; message?: string } | null;

function check(error: Err, what: string): void {
  if (error) throw new Error(`ledger ${what} failed: ${error.code ?? ""} ${error.message ?? ""}`.trim());
}

export class PostgresLedgerStore implements LedgerStore {
  constructor(private readonly db: Client) {}

  async claimDelivery(deliveryId: string, event: string): Promise<DeliveryClaim> {
    // Atomic insert-or-increment in SQL (limpid_claim_delivery), so concurrent retries can't lose a count.
    const { data, error } = await this.db.rpc("limpid_claim_delivery", { p_delivery_id: deliveryId, p_event: event });
    check(error, "claim delivery");
    const row = (data as { kind: DeliveryClaim["kind"]; attempts: number }[])[0];
    if (!row) throw new Error("ledger claim delivery returned no row");
    return { kind: row.kind, attempts: Number(row.attempts) } as DeliveryClaim;
  }

  async finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }) {
    const { error } = result.ok
      ? await this.db
          .from("webhook_deliveries")
          .update({ status: "processed", processed_at: new Date().toISOString(), last_error: null })
          .eq("delivery_id", deliveryId)
      : await this.db
          .from("webhook_deliveries")
          .update({ status: "failed", processed_at: null, last_error: clip(result.error) })
          .eq("delivery_id", deliveryId)
          .neq("status", "processed");
    check(error, "finish delivery");
  }

  async enqueueReconcile(pr: PrRef) {
    const { data, error } = await this.db.rpc("limpid_enqueue_reconcile", {
      p_installation: pr.githubInstallationId,
      p_owner: pr.owner,
      p_repo: pr.repo,
      p_pr: pr.prNumber,
    });
    check(error, "enqueue reconcile");
    return Number(data);
  }

  async retryAt(pr: PrRef) {
    const { data, error } = await this.db
      .from("reconcile_jobs")
      .select("next_attempt_at")
      .match({ github_installation_id: pr.githubInstallationId, owner: pr.owner, repo: pr.repo, pr_number: pr.prNumber, status: "pending" })
      .maybeSingle();
    check(error, "read retry time");
    return data ? new Date((data as { next_attempt_at: string }).next_attempt_at) : null;
  }

  async enqueueRechecks(before: Date, limit: number) {
    const { data, error } = await this.db.rpc("limpid_enqueue_rechecks", { p_before: before.toISOString(), p_limit: limit });
    check(error, "enqueue re-checks");
    return Number(data);
  }

  async requeueOnOpen(githubInstallationId: number, githubRepoId: number, prNumber: number) {
    const { error } = await this.db.rpc("limpid_requeue_on_open", { p_installation: githubInstallationId, p_github_repo: githubRepoId, p_pr: prNumber });
    check(error, "mark a pull request's review for another run");
  }

  async closePull(githubInstallationId: number, githubRepoId: number, prNumber: number) {
    const { error } = await this.db.rpc("limpid_close_pr", { p_installation: githubInstallationId, p_github_repo: githubRepoId, p_pr: prNumber });
    check(error, "close pull request");
  }

  async takeDue(now: Date, leaseUntil: Date, limit: number, ids?: number[]) {
    // One statement (limpid_take_jobs, FOR UPDATE SKIP LOCKED): only one runner wins each job.
    const { data, error } = await this.db.rpc("limpid_take_jobs", {
      p_now: now.toISOString(),
      p_lease_until: leaseUntil.toISOString(),
      p_limit: limit,
      p_ids: ids ?? null,
    });
    check(error, "take jobs");
    return ((data ?? []) as Record<string, unknown>[])
      .map((r) => ({
        id: Number(r.id),
        githubInstallationId: Number(r.github_installation_id),
        owner: r.owner as string,
        repo: r.repo as string,
        prNumber: Number(r.pr_number),
        attempts: Number(r.attempts),
        leaseToken: r.lease_token as string,
        // The lease we asked for; the SQL function stores exactly this value.
        leaseUntil,
      }))
      .sort((a, b) => a.id - b.id);
  }

  async finishJob(job: ReconcileJob, attempts: number, outcome: JobOutcome): Promise<FinishResult> {
    // Only while this caller still holds the lease (limpid_finish_job checks the token under a row lock).
    const { data, error } = await this.db.rpc("limpid_finish_job", {
      p_id: job.id,
      p_token: job.leaseToken,
      p_attempts: attempts,
      p_outcome: outcome === "done" ? "done" : "dead" in outcome ? "dead" : "retry",
      p_retry_at: outcome !== "done" && "retryAt" in outcome ? outcome.retryAt.toISOString() : null,
      p_error: outcome === "done" ? null : clip("dead" in outcome ? outcome.dead : outcome.error),
    });
    check(error, "finish job");
    return data as FinishResult;
  }

  async jobStatus(id: number) {
    const { data, error } = await this.db.from("reconcile_jobs").select("status").eq("id", id).maybeSingle();
    check(error, "read job");
    return ((data as { status?: "pending" | "done" | "dead" } | null)?.status ?? null) as "pending" | "done" | "dead" | null;
  }

  async currentRevision(githubInstallationId: number, githubRepoId: number, prNumber: number): Promise<CurrentRevision | null> {
    const { data, error } = await this.db.rpc("limpid_current_revision", { p_github_installation: githubInstallationId, p_github_repo: githubRepoId, p_pr: prNumber });
    check(error, "read current revision");
    const r = data as { revision_id: number; full_name: string; head_sha: string; base_sha: string; policy_version: string; signoffs: { github_login: string | null; signed_at: string }[] } | null;
    if (!r) return null;
    return {
      revisionId: Number(r.revision_id),
      fullName: r.full_name,
      headSha: r.head_sha,
      baseSha: r.base_sha,
      policyVersion: r.policy_version,
      signoffs: r.signoffs.map((s) => ({ githubLogin: s.github_login, signedAt: s.signed_at })),
    };
  }

  async signOff(revisionId: number, version: number, by: { userId: string; githubUserId: number; githubLogin: string }) {
    const { data, error } = await this.db.rpc("limpid_sign_off", {
      p_revision: revisionId,
      p_version: version,
      p_user: by.userId,
      p_github_user: by.githubUserId,
      p_github_login: by.githubLogin,
    });
    check(error, "sign off");
    return data as "signed" | "already" | "stale";
  }

  async syncRevision(input: RevisionInput) {
    const { data, error } = await this.db.rpc("limpid_sync_revision", {
      p_installation: input.githubInstallationId,
      p_account: input.accountLogin,
      p_github_repo_id: input.githubRepoId,
      p_full_name: input.fullName,
      p_pr: input.prNumber,
      p_head: input.headSha,
      p_base: input.baseSha,
      p_policy_version: input.policyVersion,
    });
    check(error, "sync revision");
    const row = (data as { revision_id: number; pr_id: number; eligible_since: string | null }[])[0];
    if (!row?.revision_id) throw new Error("ledger sync revision returned no row");
    return { revisionId: Number(row.revision_id), prId: Number(row.pr_id), eligibleSince: row.eligible_since ? new Date(row.eligible_since) : null };
  }

  async recordCiRun(revisionId: number, run: CiRunInput) {
    const { data, error } = await this.db.rpc("limpid_record_ci_run", {
      p_revision: revisionId,
      p_source: run.source,
      p_producer: run.producerAppId,
      p_check_run_id: run.checkRunId,
      p_status: run.status,
    });
    check(error, "record CI run");
    const row = (data as { evidence_id: number; attempt_num: number; counts: boolean }[])[0];
    if (!row) throw new Error("ledger record CI run returned no row");
    return { evidenceId: Number(row.evidence_id), attemptNum: Number(row.attempt_num), counts: Boolean(row.counts) };
  }

  async startAttempt(revisionId: number, kind: Exclude<EvidenceKind, "ci_check">, source: string, modelId: string | null = null) {
    const { data, error } = await this.db.rpc("limpid_start_attempt", { p_revision: revisionId, p_kind: kind, p_source: source, p_model_id: modelId });
    check(error, "start attempt");
    const row = (data as { evidence_id: number; attempt_num: number }[])[0];
    if (!row) throw new Error("ledger start attempt returned no row");
    return { evidenceId: Number(row.evidence_id), attemptNum: Number(row.attempt_num) };
  }

  async finishAttempt(evidenceId: number, result: AttemptResult) {
    const { data, error } = await this.db.rpc("limpid_finish_attempt", {
      p_evidence: evidenceId,
      p_status: result.status,
      p_blocking: result.blockingCount,
      p_findings: result.findings ?? [],
      p_cost: result.costUsd ?? 0,
    });
    check(error, "finish attempt");
    return data as "recorded" | "final";
  }

  async invalidReviews(revisionId: number) {
    return this.markedReviews(revisionId, "invalidReply");
  }

  async keylessReviews(revisionId: number) {
    return this.markedReviews(revisionId, "noAiKey");
  }

  async aiKeys(repo: RepoId) {
    const { data, error } = await this.db
      .from("repo_ai_keys")
      .select("service, sealed_key, saved_at")
      .match({ github_installation_id: repo.githubInstallationId, github_repo_id: repo.githubRepoId });
    check(error, "read AI keys");
    return (data as { service: string; sealed_key: string; saved_at: string }[]).map((r) => ({ service: r.service, sealed: r.sealed_key, savedAt: new Date(r.saved_at).toISOString() }));
  }

  async saveAiKey(repo: RepoId, service: string, sealed: string) {
    const { error } = await this.db.rpc("limpid_save_ai_key", { p_installation: repo.githubInstallationId, p_github_repo: repo.githubRepoId, p_service: service, p_sealed: sealed });
    check(error, "save AI key");
  }

  async deleteAiKey(repo: RepoId, service: string) {
    const { error } = await this.db
      .from("repo_ai_keys")
      .delete()
      .match({ github_installation_id: repo.githubInstallationId, github_repo_id: repo.githubRepoId, service });
    check(error, "delete AI key");
  }

  async deleteInstallationKeys(githubInstallationId: number, githubRepoIds?: number[]) {
    const all = () => this.db.from("repo_ai_keys").delete().eq("github_installation_id", githubInstallationId);
    if (!githubRepoIds) return check((await all()).error, "delete an installation's AI keys");
    // The ids go in the request's address, so send a limited number at a time.
    for (let i = 0; i < githubRepoIds.length; i += 100) check((await all().in("github_repo_id", githubRepoIds.slice(i, i + 100))).error, "delete removed repositories' AI keys");
  }

  private async markedReviews(revisionId: number, mark: "invalidReply" | "noAiKey") {
    const { data, error } = await this.db.from("evidence").select("source, attempt_num, findings").eq("revision_id", revisionId).eq("kind", "model_review").eq("status", "error");
    check(error, "read model reviews");
    return (data as { source: string; attempt_num: number; findings: unknown }[])
      .filter((e) => isMarked(e.findings, mark))
      .map((e) => ({ source: e.source, attemptNum: Number(e.attempt_num) }));
  }

  async snapshot(revisionId: number): Promise<RevisionSnapshot> {
    // One statement, so the version, sign-off and evidence come from one consistent snapshot.
    const { data, error } = await this.db.rpc("limpid_revision_snapshot", { p_revision: revisionId });
    check(error, "read revision snapshot");
    const snap = data as { version: number; current: boolean; signed_off: boolean; evidence: Record<string, unknown>[] } | null;
    if (!snap) throw new Error(`ledger has no revision ${revisionId}`);
    return {
      version: Number(snap.version),
      current: Boolean(snap.current),
      signedOff: Boolean(snap.signed_off),
      evidence: snap.evidence.map((r) =>
        toEvidence({
          kind: r.kind as EvidenceKind,
          source: r.source as string,
          producerAppId: r.producer_app_id === null || r.producer_app_id === undefined ? null : Number(r.producer_app_id),
          modelId: (r.model_id as string | null) ?? null,
          attemptNum: Number(r.attempt_num),
          status: r.status as EvidenceStatus,
          blockingCount: Number(r.blocking_count),
          counts: Boolean(r.counts),
        }),
      ),
    };
  }

  async recordDecision(revisionId: number, version: number, result: GateResult): Promise<DecisionWrite> {
    const { data, error } = await this.db.rpc("limpid_record_decision", {
      p_revision: revisionId,
      p_version: version,
      p_decision: result.decision,
      p_reasons: result.reasons,
    });
    check(error, "record decision");
    return data as DecisionWrite;
  }

  async enqueueReview(revisionId: number) {
    const { data, error } = await this.db.rpc("limpid_enqueue_review", { p_revision: revisionId });
    check(error, "enqueue review");
    return Number(data);
  }

  async takeReviewJobs(now: Date, leaseUntil: Date, limit: number): Promise<ReviewJob[]> {
    const { data, error } = await this.db.rpc("limpid_take_review_jobs", { p_now: now.toISOString(), p_lease_until: leaseUntil.toISOString(), p_limit: limit });
    check(error, "take review jobs");
    return ((data ?? []) as Record<string, unknown>[])
      .map((r) => {
        const [owner, repo] = String(r.full_name).split("/");
        return {
          id: Number(r.id),
          revisionId: Number(r.revision_id),
          attempts: Number(r.attempts),
          leaseToken: r.lease_token as string,
          leaseUntil,
          installationId: Number(r.installation_id),
          githubInstallationId: Number(r.github_installation_id),
          owner,
          repo,
          prNumber: Number(r.pr_number),
          headSha: r.head_sha as string,
          baseSha: r.base_sha as string,
        };
      });
  }

  async finishReviewJob(job: ReviewJob, attempts: number, outcome: JobOutcome, note?: ReviewJobNote) {
    const { data, error } = await this.db.rpc("limpid_finish_review_job", {
      p_id: job.id,
      p_token: job.leaseToken,
      p_attempts: attempts,
      p_outcome: outcome === "done" ? "done" : "dead" in outcome ? "dead" : "retry",
      p_retry_at: outcome !== "done" && "retryAt" in outcome ? outcome.retryAt.toISOString() : null,
      p_error: outcome === "done" ? null : clip("dead" in outcome ? outcome.dead : outcome.error),
      p_note: note ?? null,
    });
    check(error, "finish review job");
    return data as "done" | "retry" | "dead" | "lost";
  }

  async reserveReviewBudget(installationId: number, day: string, amountUsd: number, capUsd: number) {
    const { data, error } = await this.db.rpc("limpid_reserve_review_budget", { p_installation: installationId, p_day: day, p_amount: amountUsd, p_cap: capUsd });
    check(error, "reserve review budget");
    return Boolean(data);
  }

  async settleReviewSpend(installationId: number, day: string, reservedUsd: number, actualUsd: number) {
    const { error } = await this.db.rpc("limpid_settle_review_spend", { p_installation: installationId, p_day: day, p_reserved: reservedUsd, p_actual: actualUsd });
    check(error, "settle review spend");
  }
  async reserveJobBudget(job: ReviewJob, day: string, amountUsd: number, capUsd: number) {
    const { data, error } = await this.db.rpc("limpid_reserve_review_job", { p_job: job.id, p_token: job.leaseToken, p_day: day, p_amount: amountUsd, p_cap: capUsd });
    check(error, "reserve review job budget");
    return typeof data === "string" && data ? data : null;
  }

  async budgetFreesSoon(installationId: number, day: string, amountUsd: number, capUsd: number, now: Date) {
    const { data, error } = await this.db.rpc("limpid_review_budget_frees_soon", { p_installation: installationId, p_day: day, p_amount: amountUsd, p_cap: capUsd, p_now: now.toISOString() });
    check(error, "check review budget");
    return data === true;
  }

  async settleJobSpend(jobId: number, reservationId: string, actualUsd: number, overage = false) {
    const { data, error } = await this.db.rpc("limpid_meter_review_job", { p_job: jobId, p_reservation: reservationId, p_actual: actualUsd, p_overage: overage });
    check(error, "settle review job spend");
    return Boolean(data);
  }

}
