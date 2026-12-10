/**
 * Server-side storage for webhook idempotency and the GitHub publish outbox (T-006).
 *
 * `LedgerStore` is what the webhook handler and the outbox drain need. There are
 * two implementations: `MemoryLedgerStore` for unit tests and `PostgresLedgerStore`
 * over a `service_role` Data API client (the only role that can touch these tables).
 */
import type { createClient } from "@aws-amplifygen3/backend-client-js";

export type DeliveryClaim =
  | { kind: "new"; attempts: 1 }
  /** Seen before but not finished (crashed, failed, or a GitHub redelivery): process again. */
  | { kind: "retry"; attempts: number }
  /** Already processed: do nothing. */
  | { kind: "duplicate"; attempts: number };

export type Verdict = "pending" | "pass" | "fail";

export interface PublishRequest {
  githubInstallationId: number;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  verdict: Verdict;
  title: string;
  summary: string;
}

export interface OutboxRow extends PublishRequest {
  id: number;
  attempts: number;
  nextAttemptAt: Date;
}

export type OutboxOutcome = "sent" | "superseded" | { retryAt: Date; error: string } | { dead: string };

export interface LedgerStore {
  claimDelivery(deliveryId: string, event: string): Promise<DeliveryClaim>;
  finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }): Promise<void>;
  enqueuePublish(request: PublishRequest): Promise<number>;
  /**
   * Rows that are pending and due, each leased until `leaseUntil` (its
   * next_attempt_at moves there), so a parallel drain skips them.
   */
  takeDue(now: Date, leaseUntil: Date, limit: number): Promise<OutboxRow[]>;
  finishPublish(id: number, attempts: number, outcome: OutboxOutcome): Promise<void>;
}

const MAX_ERROR = 2000;
const clip = (s: string) => (s.length > MAX_ERROR ? `${s.slice(0, MAX_ERROR)}…` : s);

// ---------- in memory (tests) ----------

interface MemDelivery {
  event: string;
  status: "received" | "processed" | "failed";
  attempts: number;
  lastError: string | null;
}
interface MemRow extends OutboxRow {
  status: "pending" | "sent" | "superseded" | "dead";
  lastError: string | null;
}

export class MemoryLedgerStore implements LedgerStore {
  deliveries = new Map<string, MemDelivery>();
  outbox: MemRow[] = [];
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
    return { kind: "retry", attempts: d.attempts };
  }

  async finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }) {
    const d = this.deliveries.get(deliveryId);
    if (!d) throw new Error(`unknown delivery ${deliveryId}`);
    d.status = result.ok ? "processed" : "failed";
    d.lastError = result.ok ? null : clip(result.error);
  }

  async enqueuePublish(request: PublishRequest) {
    const id = this.nextId++;
    this.outbox.push({ ...request, id, attempts: 0, nextAttemptAt: new Date(0), status: "pending", lastError: null });
    return id;
  }

  async takeDue(now: Date, leaseUntil: Date, limit: number) {
    const due = this.outbox
      .filter((r) => r.status === "pending" && r.nextAttemptAt <= now)
      .sort((a, b) => a.id - b.id)
      .slice(0, limit);
    for (const r of due) r.nextAttemptAt = leaseUntil;
    return due.map((r) => ({
      id: r.id,
      githubInstallationId: r.githubInstallationId,
      owner: r.owner,
      repo: r.repo,
      prNumber: r.prNumber,
      headSha: r.headSha,
      verdict: r.verdict,
      title: r.title,
      summary: r.summary,
      attempts: r.attempts,
      nextAttemptAt: r.nextAttemptAt,
    }));
  }

  async finishPublish(id: number, attempts: number, outcome: OutboxOutcome) {
    const r = this.outbox.find((x) => x.id === id);
    if (!r) throw new Error(`unknown outbox row ${id}`);
    r.attempts = attempts;
    if (outcome === "sent" || outcome === "superseded") r.status = outcome;
    else if ("dead" in outcome) {
      r.status = "dead";
      r.lastError = clip(outcome.dead);
    } else {
      r.nextAttemptAt = outcome.retryAt;
      r.lastError = clip(outcome.error);
    }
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
    const inserted = await this.db.from("webhook_deliveries").insert({ delivery_id: deliveryId, event });
    if (!inserted.error) return { kind: "new", attempts: 1 };
    if (inserted.error.code !== "23505") check(inserted.error, "claim delivery");

    const { data, error } = await this.db.from("webhook_deliveries").select("status, attempts").eq("delivery_id", deliveryId).single();
    check(error, "read delivery");
    const row = data as { status: string; attempts: number };
    if (row.status === "processed") return { kind: "duplicate", attempts: row.attempts };
    const attempts = row.attempts + 1;
    const upd = await this.db
      .from("webhook_deliveries")
      .update({ status: "received", attempts, last_error: null })
      .eq("delivery_id", deliveryId)
      .neq("status", "processed");
    check(upd.error, "retry delivery");
    return { kind: "retry", attempts };
  }

  async finishDelivery(deliveryId: string, result: { ok: true } | { ok: false; error: string }) {
    const patch = result.ok
      ? { status: "processed", processed_at: new Date().toISOString(), last_error: null }
      : { status: "failed", processed_at: null, last_error: clip(result.error) };
    const { error } = await this.db.from("webhook_deliveries").update(patch).eq("delivery_id", deliveryId);
    check(error, "finish delivery");
  }

  async enqueuePublish(r: PublishRequest) {
    const { data, error } = await this.db
      .from("publish_outbox")
      .insert({
        github_installation_id: r.githubInstallationId,
        owner: r.owner,
        repo: r.repo,
        pr_number: r.prNumber,
        head_sha: r.headSha,
        verdict: r.verdict,
        title: r.title,
        summary: r.summary,
      })
      .select("id")
      .single();
    check(error, "enqueue publish");
    return (data as { id: number }).id;
  }

  async takeDue(now: Date, leaseUntil: Date, limit: number) {
    const { data, error } = await this.db
      .from("publish_outbox")
      .select("id, github_installation_id, owner, repo, pr_number, head_sha, verdict, title, summary, attempts, next_attempt_at")
      .eq("status", "pending")
      .lte("next_attempt_at", now.toISOString())
      .order("id")
      .limit(limit);
    check(error, "list due publishes");
    const leased: OutboxRow[] = [];
    for (const r of (data ?? []) as Record<string, unknown>[]) {
      // Compare-and-set on next_attempt_at: only one drain wins each row.
      const won = await this.db
        .from("publish_outbox")
        .update({ next_attempt_at: leaseUntil.toISOString() })
        .eq("id", r.id as number)
        .eq("status", "pending")
        .eq("next_attempt_at", r.next_attempt_at as string)
        .select("id");
      check(won.error, "lease publish");
      if ((won.data ?? []).length !== 1) continue;
      leased.push({
        id: r.id as number,
        githubInstallationId: Number(r.github_installation_id),
        owner: r.owner as string,
        repo: r.repo as string,
        prNumber: r.pr_number as number,
        headSha: r.head_sha as string,
        verdict: r.verdict as Verdict,
        title: r.title as string,
        summary: r.summary as string,
        attempts: r.attempts as number,
        nextAttemptAt: leaseUntil,
      });
    }
    return leased;
  }

  async finishPublish(id: number, attempts: number, outcome: OutboxOutcome) {
    const now = new Date().toISOString();
    const patch =
      outcome === "sent" || outcome === "superseded"
        ? { status: outcome, attempts, finished_at: now, last_error: null }
        : "dead" in outcome
          ? { status: "dead", attempts, finished_at: now, last_error: clip(outcome.dead) }
          : { attempts, next_attempt_at: outcome.retryAt.toISOString(), last_error: clip(outcome.error) };
    const { error } = await this.db.from("publish_outbox").update(patch).eq("id", id).eq("status", "pending");
    check(error, "finish publish");
  }
}
