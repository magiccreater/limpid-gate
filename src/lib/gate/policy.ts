/**
 * The effective gate policy and its version (T-007).
 *
 * A revision is (PR, head SHA, base SHA, policy version), so changing the
 * policy in any way starts a new revision and makes the old evidence stale
 * (adversarial test 10). The version is the sha256 of the policy's canonical
 * JSON: key order and check order don't change it, any real change does.
 *
 * The server's policy comes from configuration: LIMPID_TRUSTED_CHECKS lists the
 * default required CI checks, and the scan and model-review rules turn on with
 * the configured reviewers. `.limpid.yml` on the base branch is merged in per
 * pull request (gate/repo-policy.ts, gate/authorship.ts).
 */
import { createHash } from "node:crypto";
import type { GatePolicy } from "../contracts";
import { parseTrustedChecks } from "./spike";

export function defaultPolicy(env: Record<string, string | undefined> = process.env): GatePolicy {
  return {
    requiredCiChecks: parseTrustedChecks(env.LIMPID_TRUSTED_CHECKS),
    secretScan: "off",
    patternScan: "off",
    minModelFamilies: 0,
    humanSignoff: false,
  };
}

/** Stable JSON: fixed key order, checks sorted and de-duplicated. */
export function canonicalPolicyJson(policy: GatePolicy): string {
  const checks = [...new Map(policy.requiredCiChecks.map((c) => [`${c.appId}:${c.name}`, { appId: c.appId, name: c.name }])).values()].sort(
    (a, b) => a.appId - b.appId || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const reviewerModels = [...new Set(policy.reviewerModels ?? [])].sort();
  return JSON.stringify({
    v: 1,
    requiredCiChecks: checks,
    secretScan: policy.secretScan,
    patternScan: policy.patternScan,
    minModelFamilies: policy.minModelFamilies,
    humanSignoff: policy.humanSignoff,
    // Only when on, so a policy from before the weak-crypto scan (T-027) keeps its version.
    ...(policy.weakCrypto && policy.weakCrypto !== "off" ? { weakCrypto: policy.weakCrypto } : {}),
    ...(policy.quantumCrypto && policy.quantumCrypto !== "off" ? { quantumCrypto: policy.quantumCrypto } : {}),
    ...(policy.authorFamily !== undefined ? { authorFamily: policy.authorFamily } : {}),
    // Only when set, so a policy without reviewers keeps its version.
    ...(reviewerModels.length > 0 ? { reviewerModels, reviewProtocol: 2 } : {}),
  });
}

/** `sha256:<64 hex>`, the format `repos.policy_version` and `revisions.policy_version` require. */
export function policyVersion(policy: GatePolicy): string {
  return `sha256:${createHash("sha256").update(canonicalPolicyJson(policy)).digest("hex")}`;
}

/**
 * The version recorded while `.limpid.yml` is invalid. No valid policy can have it, so the broken file gets its
 * own revision: nothing collected before or after it counts there.
 */
export function invalidPolicyVersion(error: string): string {
  return `sha256:${createHash("sha256").update(JSON.stringify({ v: 1, invalidPolicyFile: error })).digest("hex")}`;
}

/** The default policy with these trusted checks required (the webhook's configuration). */
export function policyFromTrusted(trusted: GatePolicy["requiredCiChecks"]): GatePolicy {
  return { ...defaultPolicy({}), requiredCiChecks: trusted };
}

/**
 * The webhook's policy once reviewers are configured (T-008b): the trusted CI checks, the secret scan and the
 * weak-crypto scan (T-027) blocking, risky patterns and quantum-vulnerable crypto shown as warnings, and one passing review per configured
 * reviewer family.
 * With no reviewers it is `policyFromTrusted`, so nothing changes until LIMPID_REVIEWER_MODELS is set.
 * `reviewerModels` binds the policy to the configured models: replacing one changes the policy version
 * (a new revision, so a new review), and only those models' reviews count.
 */
export function policyFromConfig(trusted: GatePolicy["requiredCiChecks"], reviewerCount: number, reviewerModels?: string[]): GatePolicy {
  const base = policyFromTrusted(trusted);
  if (reviewerCount <= 0) return base;
  const policy: GatePolicy = { ...base, secretScan: "block", patternScan: "warn", weakCrypto: "block", quantumCrypto: "warn", minModelFamilies: reviewerCount };
  return reviewerModels && reviewerModels.length > 0 ? { ...policy, reviewerModels: [...reviewerModels] } : policy;
}

/** Whether a revision under this policy needs the scanner or model reviewers to run. */
export function needsReview(policy: GatePolicy): boolean {
  return policy.secretScan !== "off" || policy.patternScan !== "off" || (policy.weakCrypto ?? "off") !== "off" || (policy.quantumCrypto ?? "off") !== "off" || policy.minModelFamilies > 0;
}
