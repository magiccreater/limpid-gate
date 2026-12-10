/**
 * Server-side storage for webhook idempotency and reconcile jobs (T-006).
 *
 * A reconcile job says only "reconcile this PR". Running it reads GitHub's
 * current state and decides then, so no stored verdict can go stale, and
 * running a job twice is harmless. `MemoryLedgerStore` is for unit tests;
 * `PostgresLedgerStore` runs over a `service_role` Data API client.
 */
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
  /** The lease this caller holds: finishJob succeeds only while it still matches. */
  leaseUntil: Date;
}

export type JobOutcome = "done" | { retryAt: Date; error: string } | { dead: string };

export interface LedgerStore {
  claimDelivery(deliveryId: string, event: string): Promise<DeliveryClaim>;
  /** Never downgrades a processed delivery to failed. */
  finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }): Promise<void>;
  /** Reuses the PR's pending job (made due now) or creates one. */
  enqueueReconcile(pr: PrRef): Promise<number>;
  /**
   * Pending jobs that are due (only `ids`, when given), each leased until
   * `leaseUntil` by compare-and-set, so a parallel run skips them.
   */
  takeDue(now: Date, leaseUntil: Date, limit: number, ids?: number[]): Promise<ReconcileJob[]>;
  /** Records the outcome only if the caller still holds the lease; returns whether it did. */
  finishJob(job: ReconcileJob, attempts: number, outcome: JobOutcome): Promise<boolean>;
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
      return existing.id;
    }
    const id = this.nextId++;
    this.jobs.push({ ...pr, id, status: "pending", attempts: 0, nextAttemptAt: new Date(0), lastError: null });
    return id;
  }

  async takeDue(now: Date, leaseUntil: Date, limit: number, ids?: number[]) {
    const due = this.jobs
      .filter((j) => j.status === "pending" && j.nextAttemptAt <= now && (!ids || ids.includes(j.id)))
      .sort((a, b) => a.id - b.id)
      .slice(0, limit);
    for (const j of due) j.nextAttemptAt = leaseUntil;
    return due.map((j) => ({
      id: j.id,
      githubInstallationId: j.githubInstallationId,
      owner: j.owner,
      repo: j.repo,
      prNumber: j.prNumber,
      attempts: j.attempts,
      leaseUntil,
    }));
  }

  async finishJob(job: ReconcileJob, attempts: number, outcome: JobOutcome) {
    const j = this.jobs.find((x) => x.id === job.id);
    if (!j || j.status !== "pending" || j.nextAttemptAt.getTime() !== job.leaseUntil.getTime()) return false;
    j.attempts = attempts;
    if (outcome === "done") j.status = "done";
    else if ("dead" in outcome) {
      j.status = "dead";
      j.lastError = clip(outcome.dead);
    } else {
      j.nextAttemptAt = outcome.retryAt;
      j.lastError = clip(outcome.error);
    }
    return true;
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
    let query = this.db
      .from("reconcile_jobs")
      .select("id, github_installation_id, owner, repo, pr_number, attempts, next_attempt_at")
      .eq("status", "pending")
      .lte("next_attempt_at", now.toISOString());
    if (ids) query = query.in("id", ids);
    const { data, error } = await query.order("id").limit(limit);
    check(error, "list due jobs");
    const leased: ReconcileJob[] = [];
    for (const r of (data ?? []) as Record<string, unknown>[]) {
      // Compare-and-set on next_attempt_at: only one runner wins each job.
      const won = await this.db
        .from("reconcile_jobs")
        .update({ next_attempt_at: leaseUntil.toISOString() })
        .eq("id", r.id as number)
        .eq("status", "pending")
        .eq("next_attempt_at", r.next_attempt_at as string)
        .select("id");
      check(won.error, "lease job");
      if ((won.data ?? []).length !== 1) continue;
      leased.push({
        id: r.id as number,
        githubInstallationId: Number(r.github_installation_id),
        owner: r.owner as string,
        repo: r.repo as string,
        prNumber: r.pr_number as number,
        attempts: r.attempts as number,
        leaseUntil,
      });
    }
    return leased;
  }

  async finishJob(job: ReconcileJob, attempts: number, outcome: JobOutcome) {
    const now = new Date().toISOString();
    const patch =
      outcome === "done"
        ? { status: "done", attempts, finished_at: now, last_error: null }
        : "dead" in outcome
          ? { status: "dead", attempts, finished_at: now, last_error: clip(outcome.dead) }
          : { attempts, next_attempt_at: outcome.retryAt.toISOString(), last_error: clip(outcome.error) };
    // Only while this caller still holds the lease: an expired lease may belong to another runner now.
    const { data, error } = await this.db
      .from("reconcile_jobs")
      .update(patch)
      .eq("id", job.id)
      .eq("status", "pending")
      .eq("next_attempt_at", job.leaseUntil.toISOString())
      .select("id");
    check(error, "finish job");
    return (data ?? []).length === 1;
  }

  async jobStatus(id: number) {
    const { data, error } = await this.db.from("reconcile_jobs").select("status").eq("id", id).maybeSingle();
    check(error, "read job");
    return ((data as { status?: "pending" | "done" | "dead" } | null)?.status ?? null) as "pending" | "done" | "dead" | null;
  }
}
