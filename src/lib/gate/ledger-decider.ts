/**
 * Decide the gate from the evidence ledger (T-007).
 *
 * For the PR's current head it syncs the revision (PR, head SHA, base SHA,
 * policy version) and records every eligible trusted CI run on that head as an
 * evidence attempt of its check (producer app, name). The database numbers
 * attempts, and an older run recorded after a newer one never counts. Then it
 * evaluates one consistent snapshot of the revision and appends the decision
 * only if nothing changed since that snapshot.
 *
 * Eligibility: the PR's first revision for a head takes every run on the head.
 * A later revision for the same head (the base or the policy changed) takes
 * only runs started at or after it was created, so it starts with no evidence
 * and needs fresh runs (adversarial tests 2 and 10).
 *
 * A worker that stalled past its deadline (its lease may be someone else's
 * now) must not write: the context's guard runs before every ledger write.
 */
import type { EvidenceStatus, GatePolicy } from "../contracts";
import type { GateLedger, ReviewQueue } from "../ledger/store";
import { revisionPolicy } from "./authorship";
import { evaluateGate } from "./evaluate";
import { invalidPolicyVersion, needsReview, policyVersion } from "./policy";
import type { Decider, ReconcileContext } from "./reconcile";
import { POLICY_FILE } from "./repo-policy";
import { isTrusted, type ObservedCheckRun } from "./spike";

/** Evaluations retried when the ledger changes underneath them before the decision is written. */
export const MAX_DECISION_TRIES = 3;

/** GitHub's check-run state as an evidence status. Only `success` passes; any other conclusion fails. */
export function ciStatus(run: Pick<ObservedCheckRun, "status" | "conclusion">): EvidenceStatus {
  if (run.status !== "completed") return run.status === "in_progress" ? "running" : "pending";
  return run.conclusion === "success" ? "pass" : "fail";
}

/** Whether a run can be evidence for a revision whose runs must have started at or after `eligibleSince`. */
export function eligible(run: Pick<ObservedCheckRun, "startedAt">, eligibleSince: Date | null): boolean {
  if (eligibleSince === null) return true;
  if (!run.startedAt) return false; // unknown start: it can't prove it ran for this revision
  const started = Date.parse(run.startedAt);
  return Number.isFinite(started) && started >= eligibleSince.getTime();
}

export function ledgerDecider(
  store: GateLedger & Partial<Pick<ReviewQueue, "enqueueReview">>,
  ref: { githubInstallationId: number; owner: string; repo: string },
  configured: GatePolicy,
  /** Called once this revision's scan and reviews are queued, so the caller can start the jobs route. */
  onReviewQueued?: () => void,
): Decider {
  return async (pull, evidenceRuns, ctx: ReconcileContext = {}) => {
    const guard = () => {
      ctx.signal?.throwIfAborted();
      ctx.assertCanPublish?.();
    };
    const revision = (policyVersion: string) => ({
      githubInstallationId: ref.githubInstallationId,
      accountLogin: ref.owner,
      githubRepoId: pull.baseRepoId,
      fullName: `${ref.owner}/${ref.repo}`,
      prNumber: pull.number,
      headSha: pull.headSha,
      baseSha: pull.baseSha,
      policyVersion,
    });

    if (pull.repoPolicy?.kind === "invalid") {
      // Its own revision, so the ledger shows the same red as GitHub and the previous pass is no longer current.
      const reason = `\`${POLICY_FILE}\` on the base branch is invalid, so the gate stays closed: ${pull.repoPolicy.error}.`;
      guard();
      const { revisionId } = await store.syncRevision(revision(invalidPolicyVersion(pull.repoPolicy.error)));
      guard();
      const { version } = await store.snapshot(revisionId);
      guard();
      // "stale" means another run moved the PR on; reconcile reads GitHub again after publishing.
      await store.recordDecision(revisionId, version, { decision: "fail", reasons: [reason] });
      return { kind: "fail", summary: reason };
    }

    const policy = revisionPolicy(configured, pull);
    guard();
    const { revisionId, eligibleSince } = await store.syncRevision(revision(policyVersion(policy)));

    // The scan and model reviews run as a review job (T-008b); queueing is idempotent per revision.
    if (needsReview(policy)) {
      if (!store.enqueueReview) throw new Error("this policy needs reviews, but the ledger has no review queue");
      guard();
      await store.enqueueReview(revisionId);
      onReviewQueued?.();
    }

    // Oldest first, so a list read in one go never marks a run late.
    const runs = evidenceRuns
      .filter((run) => run.headSha === pull.headSha && isTrusted(run, policy.requiredCiChecks) && eligible(run, eligibleSince))
      .sort((a, b) => a.id - b.id);
    for (const run of runs) {
      guard();
      await store.recordCiRun(revisionId, { source: run.name, producerAppId: run.producerAppId!, checkRunId: run.id, status: ciStatus(run) });
    }

    for (let tries = 1; ; tries++) {
      guard();
      const snap = await store.snapshot(revisionId);
      const result = evaluateGate({ policy, evidence: snap.evidence, signedOff: policy.humanSignoff && snap.signedOff });
      guard();
      const written = await store.recordDecision(revisionId, snap.version, result);
      if (written !== "stale") return { kind: result.decision, summary: result.reasons.join("\n") };
      // The ledger changed since the snapshot (or another run moved the PR on): evaluate again, never write the old verdict.
      if (tries >= MAX_DECISION_TRIES) throw new Error(`gate evaluation of revision ${revisionId} kept going stale; will retry`);
    }
  };
}
