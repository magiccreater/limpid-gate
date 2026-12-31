import type { RepoPolicyFile } from "./repo-policy";
import { decideGate, type ObservedCheckRun, type SpikeVerdict, type TrustedCheck } from "./spike";

/**
 * Decides the verdict for a PR's current head from the check runs GitHub reports on it
 * (our own `limpid/gate` runs excluded). The ledger decider (gate/ledger-decider.ts) records
 * them as evidence and evaluates the revision; a plain list of trusted checks uses the
 * spike's stateless rule.
 */
export type Decider = (pull: PullSnapshot, evidenceRuns: ObservedCheckRun[], ctx?: ReconcileContext) => Promise<SpikeVerdict>;

export const GATE_CHECK_NAME = "limpid/gate";

export interface PullSnapshot {
  number: number;
  state: "open" | "closed";
  headSha: string;
  /** True when the head branch lives in a fork. */
  isFork: boolean;
  /** The base branch's commit; part of the revision. */
  baseSha: string;
  /** GitHub's id of the base repository (the repo the PR targets). */
  baseRepoId: number;
  /** Its current `owner/name`, spelled as GitHub does. Absent only in tests. */
  baseRepoName?: string;
  /** True only when GitHub reports the base repository as public. Absent counts as private. */
  isPublic?: boolean;
  /** `.limpid.yml` at the tip of the base branch. Absent only in tests and offline callers: treated as no file. */
  repoPolicy?: RepoPolicyFile;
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
  /** Set when the PR is closed: the repository it is in. Names can be reused; ids can't. */
  closedInRepoId?: number;
  published: number;
  converged: boolean;
}

function matches(current: ObservedCheckRun | undefined, verdict: SpikeVerdict): boolean {
  if (!current) return false;
  if (verdict.kind === "pending") return current.status !== "completed";
  return current.status === "completed" && current.conclusion === (verdict.kind === "pass" ? "success" : "failure");
}

const text = (s: string) => s.replace(/\r\n/g, "\n").trim();

/** Our newest check gives other reasons than the verdict does now, e.g. it still calls a finished check pending. */
function outdatedText(current: ObservedCheckRun | undefined, verdict: SpikeVerdict): boolean {
  return typeof current?.summary === "string" && text(current.summary) !== text(verdict.summary);
}

/**
 * Bring the PR's `limpid/gate` check in line with GitHub's CURRENT state.
 *
 * Every webhook, whatever its type or delivery order, calls this. It never
 * trusts the event payload: it reads the PR's head now and all check runs on
 * it, decides, and publishes only if our newest gate check disagrees, in its
 * verdict or in the reasons it shows. After
 * publishing it reads again, so a handler that published a stale verdict
 * (because another handler raced it) corrects itself. The last publisher
 * always leaves the verdict that matches the latest state it read.
 */
export async function reconcileGate(
  gh: GateGitHub,
  prNumber: number,
  decide: TrustedCheck[] | Decider,
  ourAppId: number,
  maxRounds = 3,
  ctx: ReconcileContext = {},
): Promise<ReconcileResult> {
  let published = 0;
  let headSha: string | null = null;
  let verdict: SpikeVerdict | null = null;

  for (let round = 0; round < maxRounds; round++) {
    const pull = await gh.getPull(prNumber, ctx.signal);
    if (pull.state !== "open") return { prNumber, headSha: pull.headSha, verdict: "skipped", closedInRepoId: pull.baseRepoId, published, converged: true };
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
            // No count: publishing this adds a check run, so a count would be out of date at once and publish again.
            summary: "This commit has more check runs than the gate can read, so it stays closed.",
          }
        : Array.isArray(decide)
          ? decideGate(headSha, evidence, decide)
          : await decide(pull, evidence, ctx);

    const newestOurs = ours.sort((a, b) => b.id - a.id)[0];
    // New reasons alone are published once per call: if GitHub stores the text differently, that isn't worth a retry.
    if (matches(newestOurs, verdict) && (published > 0 || !outdatedText(newestOurs, verdict))) {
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
