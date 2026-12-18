import type { Evidence, GatePolicy } from "../contracts";
import { evaluateGate } from "../gate/evaluate";
import { modelFamilyOf } from "../models/registry";
import { recorded, base, type Check } from "./data";

export const stages = ["recording", "fixed", "approved", "stale", "reviewed", "restored"] as const;
export type Stage = (typeof stages)[number];
export type Change = "head" | "base";
const original = recorded.find((p) => p.number === 5)!;
const models = new Map([
  ["Nova Pro", "apac.amazon.nova-pro-v1:0"],
  ["Qwen3 Coder", "qwen.qwen3-coder-480b-a35b-v1:0"],
]);
const policy: GatePolicy = {
  requiredCiChecks: [{ appId: 1, name: "GitHub Actions" }],
  secretScan: "block",
  patternScan: "off",
  minModelFamilies: 2,
  reviewerModels: [...models.values()],
  authorFamily: "openai",
  humanSignoff: true,
};

function asEvidence(check: Check): Evidence {
  const modelId = models.get(check.name);
  return {
    kind: check.kind,
    source: check.name,
    producerAppId: check.kind === "ci_check" ? 1 : null,
    attemptNum: check.attempt,
    blockingCount: check.blocks,
    status: check.status,
    modelId,
    modelFamily: modelId ? modelFamilyOf(modelId) : null,
    counts: !check.stale,
  };
}

// The recording stops at the failed PR. No simulated evidence is persisted or
// attached to a real commit. Recompute each frame without timers or shared state.
export function replayFrame(stage: Stage, change: Change) {
  const snapshot = original.revisions[0];
  if (stage === "recording")
    return {
      head: original.head.slice(0, 7),
      base: base.slice(0, 7),
      checks: snapshot.checks,
      signed: snapshot.signed,
      decision: snapshot.decision,
    };
  const changed = stage === "stale" || stage === "reviewed" || stage === "restored";
  const head = changed && change === "head" ? "fix-2" : "fix-1";
  const target = changed && change === "base" ? "main-2" : "main-1";
  const evidenceRevision = stage === "reviewed" || stage === "restored" ? [head, target] : ["fix-1", "main-1"];
  const stale = evidenceRevision[0] !== head || evidenceRevision[1] !== target;
  const checks: Check[] = snapshot.checks.map(({ kind, name }) => ({
    kind,
    name,
    status: "pass",
    blocks: 0,
    micros: 0,
    attempt: 1,
    time: null,
    stale,
  }));
  const signed = !stale && (stage === "approved" || stage === "restored");
  const { decision } = evaluateGate({
    policy,
    evidence: checks.filter((c) => !c.stale).map(asEvidence),
    signedOff: signed,
  });
  return { head, base: target, checks, signed, decision };
}
