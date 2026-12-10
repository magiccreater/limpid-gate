/**
 * Sends queued limpid/gate check runs to GitHub (T-006).
 *
 * Before each send it reads the PR's current head: a row for an older head is
 * marked superseded and never sent, so an older verdict can't overwrite a
 * newer one. A failed send is retried with exponential backoff, at most
 * MAX_ATTEMPTS times, then marked dead.
 */
import type { LedgerStore, OutboxRow } from "../ledger/store";

export const MAX_ATTEMPTS = 5;
export const BASE_DELAY_MS = 5_000;
export const LEASE_MS = 60_000;

export interface OutboxSender {
  /** The PR's head SHA now, or null when the PR is closed or gone. */
  currentHead(row: OutboxRow): Promise<string | null>;
  send(row: OutboxRow): Promise<void>;
}

export interface DrainResult {
  sent: number[];
  superseded: number[];
  retried: number[];
  dead: number[];
}

/** Delay before attempt `n + 1` after `n` failures: 5 s, 10 s, 20 s, 40 s. */
export function backoffMs(failures: number): number {
  return BASE_DELAY_MS * 2 ** (failures - 1);
}

export async function drainOutbox(
  store: LedgerStore,
  sender: OutboxSender,
  options: { now?: () => Date; limit?: number } = {},
): Promise<DrainResult> {
  const now = options.now ?? (() => new Date());
  const start = now();
  const rows = await store.takeDue(start, new Date(start.getTime() + LEASE_MS), options.limit ?? 20);
  const result: DrainResult = { sent: [], superseded: [], retried: [], dead: [] };

  for (const row of rows) {
    const attempts = row.attempts + 1;
    try {
      const head = await sender.currentHead(row);
      if (head !== row.headSha) {
        await store.finishPublish(row.id, attempts, "superseded");
        result.superseded.push(row.id);
        continue;
      }
      await sender.send(row);
      await store.finishPublish(row.id, attempts, "sent");
      result.sent.push(row.id);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (attempts >= MAX_ATTEMPTS) {
        await store.finishPublish(row.id, attempts, { dead: error });
        result.dead.push(row.id);
      } else {
        await store.finishPublish(row.id, attempts, { retryAt: new Date(now().getTime() + backoffMs(attempts)), error });
        result.retried.push(row.id);
      }
    }
  }
  return result;
}
