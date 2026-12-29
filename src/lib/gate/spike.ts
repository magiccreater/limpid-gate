/**
 * Enforcement spike (Dec 2026): decide the `limpid/gate` check from GitHub
 * state alone, with no database. It proves GitHub blocks a merge after a
 * push. It is replaced by the evidence ledger + outbox design in the plan.
 */

export interface TrustedCheck {
  appId: number;
  name: string;
}

/** Parse "15368:verify,15368:lint" into trusted (producer app, check name) pairs. */
export function parseTrustedChecks(value: string | undefined): TrustedCheck[] {
  return (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [appId, ...name] = part.split(":");
      return { appId: Number(appId), name: name.join(":") };
    })
    .filter((check) => Number.isInteger(check.appId) && check.appId > 0 && check.name.length > 0);
}

export interface ObservedCheckRun {
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  producerAppId: number | null;
  /** When the run started (ISO 8601), if GitHub reported it. */
  startedAt?: string | null;
  /** The text it shows, if GitHub reported it. */
  summary?: string | null;
}

export type SpikeVerdict =
  | { kind: "pending"; summary: string }
  | { kind: "pass"; summary: string }
  | { kind: "fail"; summary: string };

export function isTrusted(run: Pick<ObservedCheckRun, "name" | "producerAppId">, trusted: TrustedCheck[]): boolean {
  return trusted.some((t) => t.appId === run.producerAppId && t.name === run.name);
}

/**
 * Decide the gate for `headSha` from ALL check runs GitHub reports on it.
 * Every trusted check must have a run from its pinned producer on exactly
 * this commit, and the newest such run must have succeeded. A missing or
 * running trusted check keeps the gate pending; any failure fails it.
 * Untrusted runs and runs for other commits are ignored.
 */
export function decideGate(headSha: string, runs: ObservedCheckRun[], trusted: TrustedCheck[]): SpikeVerdict {
  const short = headSha.slice(0, 7);
  if (trusted.length === 0) {
    return { kind: "pending", summary: "No trusted checks are configured, so no evidence can count." };
  }
  const failed: string[] = [];
  const waiting: string[] = [];
  for (const want of trusted) {
    const newest = runs
      .filter((r) => r.headSha === headSha && r.name === want.name && r.producerAppId === want.appId)
      .sort((a, b) => b.id - a.id)[0];
    if (!newest || newest.status !== "completed") waiting.push(want.name);
    else if (newest.conclusion !== "success") failed.push(`${want.name} (${newest.conclusion})`);
  }
  if (failed.length > 0) {
    return { kind: "fail", summary: `Trusted checks failed on ${short}: ${failed.join(", ")}.` };
  }
  if (waiting.length > 0) {
    return { kind: "pending", summary: `Waiting for trusted checks on ${short}: ${waiting.join(", ")}.` };
  }
  return { kind: "pass", summary: `All trusted checks passed on ${short}: ${trusted.map((t) => t.name).join(", ")}.` };
}
