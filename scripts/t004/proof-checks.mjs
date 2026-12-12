// Pure checks used by prove-enforcement.mjs, kept separate so they are unit-tested.

/** Branches the proof may merge into. Never the demo's real default branch. */
export const PROOF_BASE_PREFIX = "proof-base/";

/**
 * True only for GitHub refusing the merge because of OUR required check.
 * Any other failure (409 head changed, 422, 403, network) is not proof (Codex review, PR #6).
 */
export function isGateRejection(attempt, gateName = "limpid/gate") {
  if (!attempt || attempt.ok || attempt.status !== 405) return false;
  return typeof attempt.error === "string" && attempt.error.includes(`Required status check "${gateName}"`);
}

/** True when the branch's active rules require `gateName` pinned to our App id. */
export function rulesRequireGate(rules, appId, gateName = "limpid/gate") {
  return (rules ?? []).some(
    (r) =>
      r.type === "required_status_checks" &&
      (r.parameters?.required_status_checks ?? []).some((c) => c.context === gateName && c.integration_id === appId),
  );
}

export function isProofBase(branch) {
  return typeof branch === "string" && branch.startsWith(PROOF_BASE_PREFIX) && branch.length > PROOF_BASE_PREFIX.length;
}
