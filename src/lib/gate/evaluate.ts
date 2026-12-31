/**
 * The gate decision over the evidence ledger (T-007).
 *
 * Pure: it sees only the current revision's evidence, so evidence from an
 * older head, base or policy version can never count (plan rule 1). Within the
 * revision only the latest attempt of each (kind, source) counts (rule 2), and
 * a late result stored for audit (`counts: false`) is skipped. Anything in
 * flight keeps the gate closed (rule 3).
 *
 * Precedence: a known failure is `fail` (red, with reasons) even while other
 * pieces still run; otherwise anything missing or running is `pending`; then
 * the model-family quorum; then human sign-off; only then `pass`.
 */
import { QUANTUM_CRYPTO_SOURCE, WEAK_CRYPTO_SOURCE, type EvaluateGate, type Evidence, type EvidenceKind, type GateResult } from "../contracts";
import { modelFamilyOf } from "../models/registry";

const KIND_LABEL: Record<EvidenceKind, string> = {
  ci_check: "CI check",
  secret_scan: "Secret scan",
  pattern_scan: "Pattern scan",
  model_review: "Model review",
  external_reviewer: "External reviewer",
};

/** Identifies one stream of attempts: a CI check is (producer app, name), so two apps' same-named checks never mix. */
export function streamKey(kind: EvidenceKind, source: string, producerAppId: number | null): string {
  return `${kind}\u0000${producerAppId ?? ""}\u0000${source}`;
}

/** The crypto scans are their own `pattern_scan` streams, each judged by its own setting, never by `policy.patternScan`. */
const CRYPTO_SCANS = [
  { source: WEAK_CRYPTO_SOURCE, setting: "weakCrypto", name: "weak-crypto scan" },
  { source: QUANTUM_CRYPTO_SOURCE, setting: "quantumCrypto", name: "quantum-vulnerable crypto scan" },
] as const;

function cryptoScan(e: Pick<Evidence, "kind" | "source">) {
  return e.kind === "pattern_scan" ? CRYPTO_SCANS.find((s) => s.source === e.source) : undefined;
}

/** The latest counting attempt of each (kind, producer, source). */
export function latestAttempts(evidence: Evidence[]): Map<string, Evidence> {
  const latest = new Map<string, Evidence>();
  for (const e of evidence) {
    if (!e.counts) continue;
    const key = streamKey(e.kind, e.source, e.producerAppId);
    const current = latest.get(key);
    if (!current || e.attemptNum > current.attemptNum) latest.set(key, e);
  }
  return latest;
}

function label(e: Pick<Evidence, "kind" | "source" | "producerAppId">): string {
  const crypto = cryptoScan(e);
  if (crypto) return crypto.name[0].toUpperCase() + crypto.name.slice(1);
  return `${KIND_LABEL[e.kind]} \`${e.source}\`${e.kind === "ci_check" && e.producerAppId !== null ? ` (app ${e.producerAppId})` : ""}`;
}

function attempt(e: Evidence): string {
  return `attempt ${e.attemptNum}`;
}

export const evaluateGate: EvaluateGate = ({ policy, evidence, signedOff }): GateResult => {
  const latest = latestAttempts(evidence);
  const ofKind = (kind: EvidenceKind) => [...latest.values()].filter((e) => e.kind === kind && !cryptoScan(e));
  const cryptoScans = CRYPTO_SCANS.map((scan) => ({
    scan,
    setting: policy[scan.setting] ?? "off",
    evidence: [...latest.values()].filter((e) => cryptoScan(e) === scan),
  }));
  const failed: string[] = [];
  const waiting: string[] = [];
  const notes: string[] = [];

  /** A required piece: fail on fail/error (or blocking findings), wait on pending/running. */
  const judge = (e: Evidence, blockOnFindings: boolean) => {
    if (e.status === "fail" || e.status === "error") {
      failed.push(`${label(e)} ${e.status === "error" ? "errored" : "failed"} (${attempt(e)}).`);
    } else if (e.status === "pending" || e.status === "running") {
      waiting.push(`${label(e)} is ${e.status} (${attempt(e)}).`);
    } else if (blockOnFindings && e.blockingCount > 0) {
      failed.push(`${label(e)} reported ${e.blockingCount} blocking finding${e.blockingCount === 1 ? "" : "s"} (${attempt(e)}).`);
    }
  };

  const requiresAnything =
    policy.requiredCiChecks.length > 0 || policy.secretScan === "block" || policy.patternScan === "block" || cryptoScans.some((s) => s.setting === "block") || policy.minModelFamilies > 0 || policy.humanSignoff;
  if (!requiresAnything) {
    // Fail closed: a policy that asks for no evidence can't prove anything.
    return { decision: "pending", reasons: ["The policy requires no evidence, so nothing can pass. Configure at least one required check."] };
  }

  // CI: every required check must have a latest attempt that passed.
  for (const check of policy.requiredCiChecks) {
    const e = latest.get(streamKey("ci_check", check.name, check.appId));
    if (!e) waiting.push(`CI check \`${check.name}\` (app ${check.appId}) hasn't reported on this revision yet. If it already ran, re-run it: runs from before the rules or the base branch changed don't count.`);
    else judge(e, false);
  }

  // Scans.
  if (policy.secretScan === "block") {
    const scans = ofKind("secret_scan");
    if (scans.length === 0) waiting.push("The secret scan hasn't run on this revision yet.");
    for (const e of scans) judge(e, true);
  }
  if (policy.patternScan === "block") {
    const scans = ofKind("pattern_scan");
    if (scans.length === 0) waiting.push("The pattern scan hasn't run on this revision yet.");
    for (const e of scans) judge(e, true);
  } else if (policy.patternScan === "warn") {
    for (const e of ofKind("pattern_scan")) {
      if (e.blockingCount > 0) notes.push(`${label(e)} reported ${e.blockingCount} finding${e.blockingCount === 1 ? "" : "s"} (warning only).`);
    }
  }

  for (const { scan, setting, evidence: scans } of cryptoScans) {
    if (setting === "block") {
      if (scans.length === 0) waiting.push(`The ${scan.name} hasn't run on this revision yet.`);
      for (const e of scans) judge(e, true);
    } else if (setting === "warn") {
      for (const e of scans) {
        if (e.blockingCount > 0) notes.push(`${label(e)} reported ${e.blockingCount} finding${e.blockingCount === 1 ? "" : "s"} (warning only).`);
      }
    }
  }

  // Model reviews: any failed latest review fails; the rest must reach the family quorum.
  let familiesPassed = 0;
  const independent = policy.authorFamily !== undefined;
  const minimum = independent ? Math.max(2, policy.minModelFamilies) : policy.minModelFamilies;
  if (minimum > 0) {
    if (policy.authorFamily === null) waiting.push("Authorship unverified: no trusted author record for this commit, and `.limpid.yml` on the base branch doesn't name an author.");
    if (policy.authorFamily) notes.push(`Reviews from the author family (${policy.authorFamily}) do not count toward the quorum.`);
    // With configured reviewers, a review by any other model (e.g. one since replaced) doesn't count.
    const allowed = policy.reviewerModels && policy.reviewerModels.length > 0 ? new Set(policy.reviewerModels) : null;
    if (independent && policy.authorFamily && allowed) {
      const eligible = new Set([...allowed].map(modelFamilyOf).filter(f => f && f !== policy.authorFamily));
      if (eligible.size < minimum) waiting.push(`Configure at least ${minimum} distinct non-author reviewer families. Only ${eligible.size} eligible.`);
    }
    const reviews = ofKind("model_review").filter((e) => !allowed || (e.modelId != null && allowed.has(e.modelId)));
    const passedFamilies = new Set<string>();
    for (const e of reviews) {
      judge(e, true);
      if (e.status !== "pass" || e.blockingCount !== 0) continue;
      const family = e.modelId ? modelFamilyOf(e.modelId) : e.modelFamily;
      if (independent && (!e.modelId || !allowed || family === policy.authorFamily)) continue;
      if (family) passedFamilies.add(family);
    }
    familiesPassed = passedFamilies.size;
  }

  if (failed.length > 0) return { decision: "fail", reasons: [...failed, ...waiting, ...notes] };
  if (waiting.length > 0) return { decision: "pending", reasons: [...waiting, ...notes] };
  if (familiesPassed < minimum) {
    return {
      decision: "pending",
      reasons: [`Model reviews from ${minimum} distinct families must pass; ${familiesPassed} have.`, ...notes],
    };
  }
  if (policy.humanSignoff && !signedOff) {
    return { decision: "pending", reasons: ["Evidence ready; waiting for a human to sign off on this revision.", ...notes] };
  }
  return { decision: "pass", reasons: ["All required evidence passed for this revision.", ...notes] };
};
