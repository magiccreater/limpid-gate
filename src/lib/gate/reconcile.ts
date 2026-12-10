import { decideGate, type ObservedCheckRun, type SpikeVerdict, type TrustedCheck } from "./spike";

export const GATE_CHECK_NAME = "limpid/gate";

export interface PullSnapshot {
  number: number;
  state: "open" | "closed";
  headSha: string;
  /** True when the head branch lives in a fork. */
  isFork: boolean;
}

/** The GitHub calls reconcile needs; injected so tests can fake GitHub. */
export interface GateGitHub {
  getPull(prNumber: number): Promise<PullSnapshot>;
  /** `complete: false` means GitHub had more runs than we could read. */
  listCheckRuns(sha: string): Promise<{ runs: ObservedCheckRun[]; complete: boolean; totalCount: number }>;
  /**
   * Queue the verdict for publishing and try to send it now. Resolves false when
   * the send was deferred to the outbox's retry (GitHub failed); void or true when sent.
   */
  publish(sha: string, verdict: SpikeVerdict): Promise<boolean | void>;
}

export interface ReconcileResult {
  prNumber: number;
  headSha: string | null;
  verdict: SpikeVerdict["kind"] | "skipped";
  published: number;
  /** True when a publish is queued for retry instead of sent; the outbox owns it now. */
  deferred?: boolean;
  converged: boolean;
}

function matches(current: ObservedCheckRun | undefined, verdict: SpikeVerdict): boolean {
  if (!current) return false;
  if (verdict.kind === "pending") return current.status !== "completed";
  return current.status === "completed" && current.conclusion === (verdict.kind === "pass" ? "success" : "failure");
}

/**
 * Bring the PR's `limpid/gate` check in line with GitHub's CURRENT state.
 *
 * Every webhook, whatever its type or delivery order, calls this. It never
 * trusts the event payload: it reads the PR's head now and all check runs on
 * it, decides, and publishes only if our newest gate check disagrees. After
 * publishing it reads again, so a handler that published a stale verdict
 * (because another handler raced it) corrects itself. The last publisher
 * always leaves the verdict that matches the latest state it read.
 */
export async function reconcileGate(
  gh: GateGitHub,
  prNumber: number,
  trusted: TrustedCheck[],
  ourAppId: number,
  maxRounds = 3,
): Promise<ReconcileResult> {
  let published = 0;
  let headSha: string | null = null;
  let verdict: SpikeVerdict | null = null;

  for (let round = 0; round < maxRounds; round++) {
    const pull = await gh.getPull(prNumber);
    if (pull.state !== "open") return { prNumber, headSha: pull.headSha, verdict: "skipped", published, converged: true };
    headSha = pull.headSha;

    const list = await gh.listCheckRuns(headSha);
    const runs = list.runs;
    const ours = runs.filter((r) => r.name === GATE_CHECK_NAME && r.producerAppId === ourAppId);
    const evidence = runs.filter((r) => !(r.name === GATE_CHECK_NAME && r.producerAppId === ourAppId));

    verdict = pull.isFork
      ? { kind: "pending", summary: "Pull requests from forks aren't supported yet, so this gate stays closed." }
      : !list.complete
        ? {
            kind: "pending",
            summary: `This commit has ${list.totalCount} check runs, more than the gate can read, so it stays closed.`,
          }
        : decideGate(headSha, evidence, trusted);

    const newestOurs = ours.sort((a, b) => b.id - a.id)[0];
    if (matches(newestOurs, verdict)) {
      return { prNumber, headSha, verdict: verdict.kind, published, converged: true };
    }
    const sent = await gh.publish(headSha, verdict);
    published++;
    if (sent === false) {
      // Re-reading now would only see the old check run and queue duplicates.
      return { prNumber, headSha, verdict: verdict.kind, published, converged: false, deferred: true };
    }
  }
  return { prNumber, headSha, verdict: verdict?.kind ?? "skipped", published, converged: false };
}
