/**
 * What a pull request still needs, one step per check, in words for the person looking at it.
 *
 * It explains the gate and never decides it: `evaluateGate` does that. The two must agree, so a test checks over
 * many policies and evidence sets that every step before the sign-off passed exactly when a sign-off would pass the gate.
 */
import { QUANTUM_CRYPTO_SOURCE, WEAK_CRYPTO_SOURCE, type Evidence, type GatePolicy, type ModelFamily } from "../contracts";
import { modelFamilyOf } from "../models/registry";
import { latestAttempts, streamKey } from "./evaluate";

/** action: a person has to do something. waiting: it can't start yet. */
export type StepStatus = "passed" | "failed" | "running" | "action" | "waiting";
export interface GateStep {
  kind: "ci" | "scan" | "review" | "signoff";
  name: string;
  status: StepStatus;
  /** What is happening, and what to do about it. */
  note: string;
}

const FAMILY_NAME: Partial<Record<ModelFamily, string>> = {
  anthropic: "Anthropic", "amazon-nova": "Amazon Nova", openai: "OpenAI", mistral: "Mistral", deepseek: "DeepSeek", qwen: "Qwen",
  moonshot: "Moonshot", "meta-llama": "Meta Llama", google: "Google", xai: "xAI", zai: "Z.ai", nvidia: "NVIDIA",
};
const reviewName = (family: string) => `AI review: ${FAMILY_NAME[family as ModelFamily] ?? family}`;
/** A queued review job starts with a webhook or the scheduled run; opening the page doesn't start it. */
const QUEUED = "Not started yet. It starts at the next push, CI run or scheduled check.";
const problems = (n: number) => `${n} blocking problem${n === 1 ? "" : "s"}`;
const passed = (e: Evidence) => e.status === "pass" && e.blockingCount === 0;
const unfinished = (e: Evidence) => e.status === "pending" || e.status === "running";

export function gateSteps({ policy, evidence, signedOff }: { policy: GatePolicy; evidence: Evidence[]; signedOff: boolean }): GateStep[] {
  const latest = latestAttempts(evidence);
  const steps: GateStep[] = [];

  for (const check of policy.requiredCiChecks) {
    const e = latest.get(streamKey("ci_check", check.name, check.appId));
    const step = (status: StepStatus, note: string) => steps.push({ kind: "ci", name: `CI: ${check.name}`, status, note });
    if (!e) step("action", "Needs a new run. If it already ran, re-run it on GitHub: runs from before the rules or the base branch changed don't count.");
    else if (e.status === "pass") step("passed", "Passed on this revision.");
    else if (unfinished(e)) step("running", "Running on GitHub.");
    else step("failed", "Failed. Open it on GitHub to see why, then fix it and push, or re-run it.");
  }

  const scans = scanStep(policy, [...latest.values()]);
  if (scans) steps.push(scans);
  steps.push(...reviewSteps(policy, [...latest.values()].filter((e) => e.kind === "model_review"), scans?.status === "failed"));

  if (policy.humanSignoff) {
    const ready = steps.every((s) => s.status === "passed");
    steps.push({
      kind: "signoff",
      name: "Human sign-off",
      status: !ready ? "waiting" : signedOff ? "passed" : "action",
      note: !ready ? "Opens when everything above has passed." : signedOff ? "Signed off on this revision." : "Ready for someone with write access to sign off.",
    });
  }
  return steps;
}

/** The scans run together, so they are one step. Scans that only warn never hold it up. */
function scanStep(policy: GatePolicy, latest: Evidence[]): GateStep | null {
  const crypto: string[] = [WEAK_CRYPTO_SOURCE, QUANTUM_CRYPTO_SOURCE];
  const pattern = (source: string) => latest.filter((e) => e.kind === "pattern_scan" && e.source === source);
  const blocking = [
    { on: policy.secretScan, name: "Secret scan", found: latest.filter((e) => e.kind === "secret_scan") },
    { on: policy.patternScan, name: "Risky-pattern scan", found: latest.filter((e) => e.kind === "pattern_scan" && !crypto.includes(e.source)) },
    { on: policy.weakCrypto, name: "Weak-crypto scan", found: pattern(WEAK_CRYPTO_SOURCE) },
    { on: policy.quantumCrypto, name: "Quantum-vulnerable crypto scan", found: pattern(QUANTUM_CRYPTO_SOURCE) },
  ].filter((s) => s.on === "block");
  if (blocking.length === 0) return null;
  const step = (status: StepStatus, note: string): GateStep => ({ kind: "scan", name: "Security scan", status, note });

  const bad = blocking.flatMap((s) => s.found.filter((e) => !passed(e) && !unfinished(e)).map((e) => ({ name: s.name, e })));
  if (bad.length > 0) {
    const what = bad.map(({ name, e }) => (e.blockingCount > 0 ? `${name}: ${problems(e.blockingCount)}.` : `${name}: ${e.status === "error" ? "couldn't finish" : "failed"}.`));
    return step("failed", `${what.join(" ")} Fix it and push a new commit.`);
  }
  if (blocking.some((s) => s.found.some(unfinished))) return step("running", "Scanning the change.");
  if (blocking.some((s) => s.found.length === 0)) return step("waiting", QUEUED);
  return step("passed", "Nothing found that blocks this change.");
}

function reviewSteps(policy: GatePolicy, found: Evidence[], scanFailed: boolean): GateStep[] {
  const independent = policy.authorFamily !== undefined;
  const minimum = independent ? Math.max(2, policy.minModelFamilies) : policy.minModelFamilies;
  if (minimum <= 0) return [];
  const steps: GateStep[] = [];
  const add = (name: string, status: StepStatus, note: string) => steps.push({ kind: "review", name, status, note });
  if (policy.authorFamily === null) add("Code author", "action", "Unknown. Set `author` in `.limpid.yml` on the base branch, so the AI that wrote the code can't approve it.");

  const allowed = policy.reviewerModels?.length ? new Set(policy.reviewerModels) : null;
  const configured = new Set([...(allowed ?? [])].map(modelFamilyOf).filter((f) => f !== null && f !== policy.authorFamily) as ModelFamily[]);
  if (independent && policy.authorFamily && allowed && configured.size < minimum) {
    add("AI reviewers", "action", `This server needs reviewers from at least ${minimum} AI families other than the author's, and has ${configured.size}.`);
  }

  const seen = new Set<string>();
  const approved = new Set<string>();
  for (const e of found) {
    if (allowed && (e.modelId == null || !allowed.has(e.modelId))) continue;
    const family = e.modelId ? modelFamilyOf(e.modelId) : e.modelFamily;
    const name = reviewName(family ?? e.source);
    if (family) seen.add(family);
    if (passed(e)) {
      // The author's own family, or a model we can't place, is no independent approval.
      if (!family || (independent && (!e.modelId || !allowed || family === policy.authorFamily))) continue;
      approved.add(family);
      add(name, "passed", "Approved this revision.");
    } else if (unfinished(e)) add(name, "running", "Reviewing the change.");
    else if (e.status === "error") add(name, "failed", "Couldn't finish, so it can't count. It may try again by itself. If it stays like this, check the repository's AI keys, or push a new commit.");
    else add(name, "failed", e.blockingCount > 0 ? `Reported ${problems(e.blockingCount)}. Fix it and push a new commit.` : "Didn't approve this revision. Push a new commit for a fresh review.");
  }
  // Once enough families have approved, the gate no longer waits for the others. After a failure, or without the
  // setup it needs, a review that hasn't run may never run on this revision, so don't promise that it will.
  const held = scanFailed || steps.some((s) => s.status === "failed" || s.status === "action");
  if (approved.size < minimum) for (const family of configured) if (!seen.has(family)) add(reviewName(family), "waiting", held ? "Hasn't run. Fix what is blocking above first." : QUEUED);
  if (approved.size < minimum && steps.every((s) => s.status === "passed")) {
    add("AI reviews", "waiting", `${approved.size} of the ${minimum} AI families needed have approved this revision.`);
  }
  return steps;
}

/** The one thing to say first: what is stopping this pull request. Null when nothing before the sign-off is. */
export function blockedBy(steps: readonly GateStep[]): { title: string; text: string } | null {
  const before = steps.filter((s) => s.kind !== "signoff" && s.status !== "passed");
  if (before.length === 0) return null;
  const names = (status: StepStatus) => before.filter((s) => s.status === status).map((s) => s.name);
  const failed = names("failed");
  if (failed.length > 0) return { title: "Blocked", text: `Needs fixing: ${failed.join(", ")}.` };
  const action = names("action");
  if (action.length > 0) return { title: "Something needs you", text: `Waiting on: ${action.join(", ")}. See what to do below.` };
  const running = names("running");
  if (running.length > 0) return { title: "Checks are running", text: `Still running: ${running.join(", ")}.` };
  return { title: "Waiting for checks to start", text: `Not started: ${names("waiting").join(", ")}.` };
}
