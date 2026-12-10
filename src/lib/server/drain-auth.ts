import { timingSafeEqual } from "node:crypto";

export const MIN_DRAIN_SECRET_LENGTH = 32;

/**
 * Decides whether a drain request may run. 503 when the configured secret is
 * missing or too short (misconfiguration), 401 when the request's doesn't match.
 */
export function drainAuth(configured: string | undefined, presented: string | null): { ok: true } | { ok: false; status: 401 | 503 } {
  if (!configured || configured.length < MIN_DRAIN_SECRET_LENGTH) return { ok: false, status: 503 };
  if (!presented) return { ok: false, status: 401 };
  const a = Buffer.from(configured);
  const b = Buffer.from(presented);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, status: 401 };
  return { ok: true };
}
