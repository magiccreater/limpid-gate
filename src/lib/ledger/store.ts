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

export interface LedgerStore {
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

export class MemoryLedgerStore implements LedgerStore {
  deliveries = new Map<string, MemDelivery>();
  jobs: MemJob[] = [];
  private nextId = 1;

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
}
