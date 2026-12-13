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
  getPull(prNumber: number, signal?: AbortSignal): Promise<PullSnapshot>;
  /** `complete: false` means GitHub had more runs than we could read. */
  listCheckRuns(sha: string, signal?: AbortSignal): Promise<{ runs: ObservedCheckRun[]; complete: boolean; totalCount: number }>;
  publish(sha: string, verdict: SpikeVerdict, signal?: AbortSignal): Promise<void>;
}

/** Limits from the job that runs this reconcile (see gate/jobs.ts). */
export interface ReconcileContext {
  /** Aborts every GitHub call when the job's run ends. */
  signal?: AbortSignal;
  /** Called right before each publish; throws if this run may no longer publish. */
  assertCanPublish?: () => void;
}

export interface ReconcileResult {
  prNumber: number;
  headSha: string | null;
  verdict: SpikeVerdict["kind"] | "skipped";
  published: number;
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
  ctx: ReconcileContext = {},
): Promise<ReconcileResult> {
  let published = 0;
  let headSha: string | null = null;
  let verdict: SpikeVerdict | null = null;

  for (let round = 0; round < maxRounds; round++) {
    const pull = await gh.getPull(prNumber, ctx.signal);
    if (pull.state !== "open") return { prNumber, headSha: pull.headSha, verdict: "skipped", published, converged: true };
    headSha = pull.headSha;

    const list = await gh.listCheckRuns(headSha, ctx.signal);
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
    // A run that stalled past its deadline (its lease may be someone else's now) must not publish.
    ctx.signal?.throwIfAborted();
    ctx.assertCanPublish?.();
    await gh.publish(headSha, verdict, ctx.signal);
    published++;
  }
  return { prNumber, headSha, verdict: verdict?.kind ?? "skipped", published, converged: false };
}
