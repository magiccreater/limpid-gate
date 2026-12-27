/**
 * Ask GitHub to send failed webhook deliveries again (T-023). GitHub never
 * retries on its own, so a push whose webhook failed would leave the gate
 * without a run until the next event.
 *
 * A redelivery keeps its delivery id (guid), so the ledger's claim makes a
 * repeat harmless. A guid is settled once any of its attempts got a 2xx.
 */
import type { AppDelivery } from "./app";

/** Older failures are left alone: GitHub keeps deliveries for only a few days, and a later event has usually reconciled the PR. */
export const REDELIVER_WINDOW_MS = 24 * 60 * 60_000;
/** Attempts per delivery, counting the first. */
export const MAX_DELIVERY_ATTEMPTS = 5;
/** Wait after an attempt before asking again; doubles with every attempt. */
export const REDELIVER_BASE_DELAY_MS = 2 * 60_000;
/** Most redeliveries one run asks for. */
export const REDELIVER_LIMIT = 10;

export interface DeliveryApi {
  /** Newest first, back to `since`. `complete` is false if there were more pages than we read. */
  list(since: Date, signal?: AbortSignal): Promise<{ deliveries: AppDelivery[]; complete: boolean }>;
  redeliver(id: string, signal?: AbortSignal): Promise<void>;
}

export interface RedeliverResult {
  /** Failed deliveries (guids) with no successful attempt in the window. */
  failed: number;
  redelivered: string[];
  /** Out of attempts: these need a person. */
  exhausted: string[];
  errors: { guid: string; error: string }[];
  complete: boolean;
}

export async function redeliverFailed(api: DeliveryApi, now = new Date(), signal?: AbortSignal): Promise<RedeliverResult> {
  const { deliveries, complete } = await api.list(new Date(now.getTime() - REDELIVER_WINDOW_MS), signal);
  const byGuid = new Map<string, AppDelivery[]>();
  for (const d of deliveries) byGuid.set(d.guid, [...(byGuid.get(d.guid) ?? []), d]);

  const result: RedeliverResult = { failed: 0, redelivered: [], exhausted: [], errors: [], complete };
  const due: { guid: string; latest: AppDelivery }[] = [];
  for (const [guid, attempts] of byGuid) {
    if (attempts.some((a) => a.statusCode >= 200 && a.statusCode < 300)) continue;
    result.failed++;
    if (attempts.length >= MAX_DELIVERY_ATTEMPTS) {
      result.exhausted.push(guid);
      continue;
    }
    const latest = attempts.reduce((a, b) => (b.deliveredAt > a.deliveredAt ? b : a));
    if (now.getTime() - latest.deliveredAt.getTime() >= REDELIVER_BASE_DELAY_MS * 2 ** (attempts.length - 1)) due.push({ guid, latest });
  }
  due.sort((a, b) => a.latest.deliveredAt.getTime() - b.latest.deliveredAt.getTime());
  for (const { guid, latest } of due.slice(0, REDELIVER_LIMIT)) {
    if (signal?.aborted) {
      result.complete = false; // out of time: the next run asks for the rest
      break;
    }
    try {
      await api.redeliver(latest.id, signal);
      result.redelivered.push(guid);
    } catch (e) {
      result.errors.push({ guid, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}
