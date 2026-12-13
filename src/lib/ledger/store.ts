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

/** The ledger side of the gate (T-007): revisions, server-numbered attempts, decisions. */
export interface GateLedger {
  /** Upserts the installation, repo and PR, and returns the revision (created if new). */
  syncRevision(input: RevisionInput): Promise<{ revisionId: number; prId: number }>;
  /**
   * One evidence attempt per check run. A new run gets the next attempt number; one older than a
   * run already recorded for the check is stored with counts = false. A known run's status only moves forward.
   */
  recordCiRun(revisionId: number, run: CiRunInput): Promise<{ evidenceId: number; attemptNum: number; counts: boolean }>;
  /** Starts the next attempt of a scan or model review, as running. */
  startAttempt(revisionId: number, kind: Exclude<EvidenceKind, "ci_check">, source: string, modelId?: string | null): Promise<{ evidenceId: number; attemptNum: number }>;
  /** Records an attempt's result; "final" if it already had one (nothing changes). */
  finishAttempt(evidenceId: number, result: AttemptResult): Promise<"recorded" | "final">;
  /** Every attempt of the revision. Model families come from the server-side registry, never from the row. */
  listEvidence(revisionId: number): Promise<Evidence[]>;
  hasSignoff(revisionId: number): Promise<boolean>;
  /** Appends the decision unless it equals the revision's latest one; true when appended. */
  recordDecision(revisionId: number, result: GateResult): Promise<boolean>;
}

export interface LedgerStore extends GateLedger {
  claimDelivery(deliveryId: string, event: string): Promise<DeliveryClaim>;
  /** Never downgrades a processed delivery to failed. */
  finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }): Promise<void>;
  /**
   * Reuses the PR's pending job or creates one. A job waiting on backoff is made
   * due now; a leased job keeps its lease and is marked to run again.
   */
  enqueueReconcile(pr: PrRef): Promise<number>;
  /**
   * Leases pending jobs that are due and not leased (or whose lease has
   * expired), only `ids` when given. A parallel run skips them.
   */
  takeDue(now: Date, leaseUntil: Date, limit: number, ids?: number[]): Promise<ReconcileJob[]>;
  /** Records the outcome only if the caller still holds the lease. */
  finishJob(job: ReconcileJob, attempts: number, outcome: JobOutcome): Promise<FinishResult>;
  /** The job's status now, or null if there's no such job. */
  jobStatus(id: number): Promise<"pending" | "done" | "dead" | null>;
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
}

interface MemEvidence {
  id: number;
  revisionId: number;
  kind: EvidenceKind;
  source: string;
  modelId: string | null;
  attemptNum: number;
  status: EvidenceStatus;
  blockingCount: number;
  externalId: string | null;
  counts: boolean;
}

const FINAL: EvidenceStatus[] = ["pass", "fail", "error"];

/** The registry decides a model review's family; a row's own claim is never trusted. */
function toEvidence(e: { kind: EvidenceKind; source: string; modelId: string | null; attemptNum: number; status: EvidenceStatus; blockingCount: number; counts: boolean }): Evidence {
  return {
    kind: e.kind,
    source: e.source,
    attemptNum: e.attemptNum,
    status: e.status,
    blockingCount: e.blockingCount,
    modelFamily: e.kind === "model_review" && e.modelId ? modelFamilyOf(e.modelId) : null,
    counts: e.counts,
  };
}

export class MemoryLedgerStore implements LedgerStore {
  deliveries = new Map<string, MemDelivery>();
  jobs: MemJob[] = [];
  prs = new Map<string, number>();
  revisions: (RevisionInput & { id: number; prId: number })[] = [];
  evidence: MemEvidence[] = [];
  decisions: { revisionId: number; decision: GateResult["decision"]; reasons: string[] }[] = [];
  signoffs: { revisionId: number; userId: string }[] = [];
  private nextId = 1;
  private nextRow = 1;

  async syncRevision(input: RevisionInput) {
    const prKey = `${input.githubInstallationId}:${input.githubRepoId}:${input.prNumber}`;
    if (!this.prs.has(prKey)) this.prs.set(prKey, this.nextRow++);
    const prId = this.prs.get(prKey)!;
    const existing = this.revisions.find(
      (r) => r.prId === prId && r.headSha === input.headSha && r.baseSha === input.baseSha && r.policyVersion === input.policyVersion,
    );
    if (existing) return { revisionId: existing.id, prId };
    const id = this.nextRow++;
    this.revisions.push({ ...input, id, prId });
    return { revisionId: id, prId };
  }

  async recordCiRun(revisionId: number, run: CiRunInput) {
    const ofCheck = this.evidence.filter((e) => e.revisionId === revisionId && e.kind === "ci_check" && e.source === run.source);
    const known = ofCheck.find((e) => e.externalId === String(run.checkRunId));
    if (known) {
      if (!FINAL.includes(known.status) && known.status !== run.status && !(known.status === "running" && run.status === "pending")) known.status = run.status;
      return { evidenceId: known.id, attemptNum: known.attemptNum, counts: known.counts };
    }
    const newest = ofCheck.reduce((max, e) => Math.max(max, Number(e.externalId)), -Infinity);
    const row: MemEvidence = {
      id: this.nextRow++,
      revisionId,
      kind: "ci_check",
      source: run.source,
      modelId: null,
      attemptNum: ofCheck.reduce((max, e) => Math.max(max, e.attemptNum), 0) + 1,
      status: run.status,
      blockingCount: 0,
      externalId: String(run.checkRunId),
      counts: ofCheck.length === 0 || run.checkRunId > newest,
    };
    this.evidence.push(row);
    return { evidenceId: row.id, attemptNum: row.attemptNum, counts: row.counts };
  }

  async startAttempt(revisionId: number, kind: Exclude<EvidenceKind, "ci_check">, source: string, modelId: string | null = null) {
    const last = this.evidence.filter((e) => e.revisionId === revisionId && e.kind === kind && e.source === source).reduce((max, e) => Math.max(max, e.attemptNum), 0);
    const row: MemEvidence = { id: this.nextRow++, revisionId, kind, source, modelId, attemptNum: last + 1, status: "running", blockingCount: 0, externalId: null, counts: true };
    this.evidence.push(row);
    return { evidenceId: row.id, attemptNum: row.attemptNum };
  }

  async finishAttempt(evidenceId: number, result: AttemptResult) {
    const e = this.evidence.find((x) => x.id === evidenceId);
    if (!e) throw new Error(`no evidence ${evidenceId}`);
    if (FINAL.includes(e.status)) return "final" as const;
    e.status = result.status;
    e.blockingCount = result.blockingCount;
    return "recorded" as const;
  }

  async listEvidence(revisionId: number) {
    return this.evidence.filter((e) => e.revisionId === revisionId).map(toEvidence);
  }

  async hasSignoff(revisionId: number) {
    return this.signoffs.some((x) => x.revisionId === revisionId);
  }

  async recordDecision(revisionId: number, result: GateResult) {
    const last = this.decisions.filter((d) => d.revisionId === revisionId).at(-1);
    if (last && last.decision === result.decision && JSON.stringify(last.reasons) === JSON.stringify(result.reasons)) return false;
    this.decisions.push({ revisionId, decision: result.decision, reasons: [...result.reasons] });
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
    this.jobs.push({ ...pr, id, status: "pending", attempts: 0, nextAttemptAt: new Date(0), leaseUntil: null, leaseToken: null, rerun: false, lastError: null });
    return id;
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
      j.lastError = null;
      return "done";
    }
    if ("dead" in outcome) {
      j.status = "dead";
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
    const row = (data as { revision_id: number; pr_id: number }[])[0];
    if (!row?.revision_id) throw new Error("ledger sync revision returned no row");
    return { revisionId: Number(row.revision_id), prId: Number(row.pr_id) };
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

  async listEvidence(revisionId: number) {
    const { data, error } = await this.db
      .from("evidence")
      .select("kind, source, model_id, attempt_num, status, blocking_count, counts")
      .eq("revision_id", revisionId)
      .order("id");
    check(error, "list evidence");
    return ((data ?? []) as Record<string, unknown>[]).map((r) =>
      toEvidence({
        kind: r.kind as EvidenceKind,
        source: r.source as string,
        modelId: (r.model_id as string | null) ?? null,
        attemptNum: Number(r.attempt_num),
        status: r.status as EvidenceStatus,
        blockingCount: Number(r.blocking_count),
        counts: Boolean(r.counts),
      }),
    );
  }

  async hasSignoff(revisionId: number) {
    const { data, error } = await this.db.from("signoffs").select("id").eq("revision_id", revisionId).limit(1);
    check(error, "read sign-offs");
    return ((data ?? []) as unknown[]).length > 0;
  }

  async recordDecision(revisionId: number, result: GateResult) {
    const { data, error } = await this.db.rpc("limpid_record_decision", { p_revision: revisionId, p_decision: result.decision, p_reasons: result.reasons });
    check(error, "record decision");
    return Boolean(data);
  }
}
