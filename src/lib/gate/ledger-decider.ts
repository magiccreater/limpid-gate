/**
 * Decide the gate from the evidence ledger (T-007).
 *
 * For the PR's current head it syncs the revision (PR, head SHA, base SHA,
 * policy version), records every trusted CI run on that head as an evidence
 * attempt (the database numbers attempts, and an older run recorded after a
 * newer one never counts), evaluates the revision's evidence, and appends the
 * decision when it changed. Evidence of any other head, base or policy version
 * belongs to another revision, so it can't count here.
 */
import type { GatePolicy } from "../contracts";
import type { EvidenceStatus } from "../contracts";
import type { GateLedger } from "../ledger/store";
import { evaluateGate } from "./evaluate";
import { policyVersion } from "./policy";
import type { Decider } from "./reconcile";
import { isTrusted, type ObservedCheckRun } from "./spike";

/** GitHub's check-run state as an evidence status. Only `success` passes; any other conclusion fails. */
export function ciStatus(run: Pick<ObservedCheckRun, "status" | "conclusion">): EvidenceStatus {
  if (run.status !== "completed") return run.status === "in_progress" ? "running" : "pending";
  return run.conclusion === "success" ? "pass" : "fail";
}

export function ledgerDecider(store: GateLedger, ref: { githubInstallationId: number; owner: string; repo: string }, policy: GatePolicy): Decider {
  const version = policyVersion(policy);
  return async (pull, evidenceRuns) => {
    const { revisionId } = await store.syncRevision({
      githubInstallationId: ref.githubInstallationId,
      accountLogin: ref.owner,
      githubRepoId: pull.baseRepoId,
      fullName: `${ref.owner}/${ref.repo}`,
      prNumber: pull.number,
      headSha: pull.headSha,
      baseSha: pull.baseSha,
      policyVersion: version,
    });
    // Oldest first, so a list read in one go never marks a run late.
    const trusted = evidenceRuns
      .filter((run) => run.headSha === pull.headSha && isTrusted(run, policy.requiredCiChecks))
      .sort((a, b) => a.id - b.id);
    for (const run of trusted) {
      await store.recordCiRun(revisionId, { source: run.name, producerAppId: run.producerAppId!, checkRunId: run.id, status: ciStatus(run) });
    }
    const evidence = await store.listEvidence(revisionId);
    const signedOff = policy.humanSignoff ? await store.hasSignoff(revisionId) : false;
    const result = evaluateGate({ policy, evidence, signedOff });
    await store.recordDecision(revisionId, result);
    return { kind: result.decision, summary: result.reasons.join("\n") };
  };
}
