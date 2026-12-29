---
id: T-007
type: feature
title: Gate evaluator over the ledger with attempt numbers
risk: high            # migrations, concurrency, the merge decision itself
status: draft
---

# T-007 · Gate evaluator over the ledger with attempt numbers

## Why
The gate still decides from GitHub's check runs alone (the enforcement spike's `decideGate`).
Nothing is written to the ledger, so there is no revision binding and no attempt order. The
evidence has no audit record, and a policy change can't make old proof stale. The plan's
trust rules 1–3 and 6 (revision binding, server-assigned attempts, in-flight keeps the gate
closed, one writer for decisions) need the ledger. Adversarial tests 2, 3, 4, 5 and 10 must pass
before feature freeze (2027-01-09).

## What
- **Pure evaluator** (`src/lib/gate/evaluate.ts`, type in `src/lib/contracts.ts`):
  `evaluateGate({ policy, evidence, signedOff })` returns a `GateResult` (decision plus reasons).
  It uses only the current revision's evidence and the latest attempt of each `(kind, source)`.
  Rows stored for audit (`counts = false`) are skipped. Precedence:
  1. Any required piece whose latest attempt is `fail` or `error`, or a blocking scan finding → **fail**.
  2. Otherwise, anything missing, `pending` or `running` → **pending**.
  3. Otherwise, too few distinct passing model families → **pending**.
  4. Otherwise, sign-off required and missing → **pending**, with the reason "evidence ready; waiting for human sign-off".
  5. Otherwise → **pass**.
- **Effective policy and its version** (`src/lib/gate/policy.ts`): the default policy comes from
  configuration, with `LIMPID_TRUSTED_CHECKS` as the required CI checks. Scans, model families and
  sign-off are off until T-008, T-009 and T-011 provide them. `policy_version` is the
  `sha256:` hash of the policy's canonical JSON, so any change to it gives a new version.
  `.limpid.yml` loading (T-013) will feed the same function.
- **Migration** (`migrations/2026121…_gate_attempts.sql`):
  - `evidence` gains `external_id text` (the GitHub check-run id for CI) and
    `counts boolean not null default true`, with `unique (revision_id, kind, source, external_id)`.
  - Server-only SQL functions (service_role only):
    - `limpid_sync_revision`: upserts the installation, repo, PR and revision; sets the PR's
      `current_head_sha`; returns ids. The PR row is locked.
    - `limpid_record_ci_run`: idempotent per check run. It gives a new run the next attempt
      number under the PR lock. A run whose GitHub id is lower than one already recorded is stored
      with `counts = false` (a late result). It updates the status of a run that isn't final yet.
    - `limpid_start_attempt` and `limpid_finish_attempt`: for scans and model reviews (T-008).
      A finish on an older attempt is stored and never counts, because only the latest
      `attempt_num` is read.
    - `limpid_record_decision`: appends to `gate_decisions` only when the decision or reasons
      differ from the revision's latest one.
- **Store** (`src/lib/ledger/store.ts`): `syncRevision`, `recordCiRun`, `startAttempt`,
  `finishAttempt`, `listEvidence`, `hasSignoff`, `recordDecision`. In-memory and Postgres versions.
- **Reconcile** (`src/lib/gate/reconcile.ts`): read the PR, which now includes the base SHA and
  repo id. Then sync the revision under the current policy version, record every trusted CI run on
  the head, evaluate from the ledger, record the decision, and publish only if GitHub's
  `limpid/gate` differs. Fork PRs and incomplete check-run lists stay pending, as now.

## Out of scope
- Model reviewers and scans producing evidence (T-008). The functions and evaluator rules for them land here.
- Author family and its exclusion from the quorum (T-009). Here the quorum counts distinct passing families only.
- Sign-off UI (T-011) and `.limpid.yml` loading (T-013). Sign-off is off in the default policy, so the gate can still go green.
- Deploying the migration to preview (needs Chintan's go-ahead).

## Requirements
- FR-001: Evidence MUST count only for the revision `(pr, head_sha, base_sha, policy_version)` it was recorded under; a new head, base or policy version MUST start a new revision with no evidence.
- FR-002: Attempt numbers MUST be assigned by the database under a lock on the PR row; callers can't choose them.
- FR-003: For each `(kind, source)` only the latest attempt counts; a result for an older attempt MUST be stored and MUST NOT change the decision.
- FR-004: A CI check run older (lower GitHub id) than one already recorded for the same check MUST be stored with `counts = false`.
- FR-005: A required piece whose latest attempt is `pending` or `running` MUST keep the gate from passing.
- FR-006: Any required piece whose latest attempt is `fail` or `error` MUST make the gate `fail`, with the source named in the reasons.
- FR-007: Only CI runs from a trusted `(producer app id, check name)` on exactly the revision's head SHA MUST be recorded.
- FR-008: Every evaluation that changes the revision's decision MUST append a `gate_decisions` row; identical re-evaluations MUST NOT.
- FR-009: The new functions MUST NOT be callable by `anon` or `authenticated`; existing RLS and append-only rules MUST still hold.
- FR-010: The evaluator MUST be pure (no I/O, no clock).
- FR-011: A CI check MUST be identified by (producer app id, name): attempts, lateness and requirements are per producer, and a CI attempt without a producer MUST be refused. (Codex review of #15)
- FR-012: Only the PR's first revision for a head MAY take CI runs that already exist on that head. A later revision for the same head (base or policy changed) MUST count only runs that started at or after it was created, and none with an unknown start. (Codex review of #15)
- FR-013: A decision MUST be appended only if the revision is the PR's current one and nothing on the PR's ledger changed since the snapshot it was evaluated from; otherwise the evaluation MUST be redone and its old result never written or published. (Codex review of #15)
- FR-014: A worker past its job deadline MUST NOT write to the ledger: the deadline guard runs before syncing the revision, before each evidence write and before the decision. (Review of #15)

## Acceptance criteria
- AC-001 (test 2, FR-001/005): after a passing CI run on head A, a push to head B gives a new revision. The gate is pending with no evidence, then follows only B's runs.
- AC-002 (test 3, FR-003/006): CI attempt 1 passes, then a re-run (attempt 2) fails, and the gate is `fail`.
- AC-003 (test 4, FR-003/004): attempt 2 is pending and attempt 1's late pass arrives. The gate stays pending. For CI, an older check run recorded after a newer one is stored with `counts = false` and never turns the gate green.
- AC-004 (test 5, FR-005): a required check whose latest attempt is running keeps the gate pending, even when every other piece passes.
- AC-005 (test 10, FR-001): changing the effective policy (adding a required check) gives a new policy version and a new revision. Old evidence doesn't count, and the gate goes pending.
- AC-006 (FR-002, Postgres): concurrent `start_attempt` calls for one `(revision, kind, source)` get distinct consecutive numbers.
- AC-007 (FR-008): re-evaluating with no change appends no decision; a change appends exactly one.
- AC-008 (FR-009): `anon` and `authenticated` can't execute any new function, and can't write `evidence` or `gate_decisions`.
- AC-009 (FR-007): an untrusted check with the same name, or a run on another SHA, is not recorded.
- AC-010 (FR-011): two required `verify` checks from different apps: one passing with the other missing is pending; the other failing with a newer pass from the first is fail; in Postgres one app's run can't mark the other's late, and a CI row without a producer is refused.
- AC-011 (FR-013): a snapshot read before a newer failure can't append its pass (stale); the decider re-reads and records the failure; a revision that is no longer current can't append.
- AC-012 (FR-014): with the deadline already passed, reconcile writes no revision, evidence or decision; passing it part-way stops the writes after it.
- AC-013: returning to an earlier (head, base, policy) after another one starts a new revision generation, with none of the old evidence or sign-offs, and needs CI runs started after it; syncing the current tuple again reuses its revision (Codex P1 on #15, migration `20261214015000_revision_generations.sql`).
- AC-014: when the verdict stays the same but its reasons change, the check on GitHub shows the new reasons; that alone publishes at most once per reconcile.

## Non-functional
- Latency: a reconcile adds two to four ledger round trips. The webhook still answers within 8 s (T-006). Re-measure push-to-pending with `scripts/t004/prove-enforcement.mjs` after deploy.
- Security: like T-006's helpers, the functions run with the caller's rights and an empty `search_path`, and execute is granted to `service_role` only (which bypasses RLS).

## Dependencies and access
- T-005 and T-006 (merged). The local stack for the Postgres tests. No new npm dependencies.

## Rollback
- Code: revert `reconcile.ts` to decide from GitHub's check runs (the spike path still exists).
- Schema: no down migrations. A follow-up migration drops the functions. The added columns are harmless if unused.

## Reviewers
- Codex (required: `src/lib/gate/`, `migrations/`, `src/lib/contracts.ts`) and Gemini.

## Open questions
- none

## Answers
- 2026-12-14 · Fail takes precedence over pending: a known failure is shown red with reasons, even while other pieces run. The gate is closed either way. (Plan rule 3 is about pending versus pass.)
- 2026-12-14 · Sign-off is off in the default policy until the sign-off UI exists (T-011). Otherwise no PR could ever go green.
- 2026-12-14 · CI attempt order follows GitHub's check-run id, not arrival order. A re-run always gets a higher id.

## Tasks
- [x] 1. Contract types (`GatePolicy`, `Evidence.counts`, evidence status `error`) and the pure evaluator with AC-001–AC-005 unit tests.
- [x] 2. Policy module and version hash.
- [x] 3. Migration and Postgres store; AC-006, AC-008 and the AC-003 CI case on the local stack.
- [x] 4. In-memory store; reconcile over the ledger; AC-007 and AC-009; webhook tests still green.
- [ ] 5. Lint, typecheck, tests, build; PR.

## Convergence
Converged 2026-12-14 (Claude).
- AC-001–AC-005: `src/lib/gate/evaluate.test.ts` (pure rules), `src/lib/gate/ledger-decider.test.ts` (reconcile over the in-memory ledger) and `src/lib/gate/policy.test.ts` (policy version).
- AC-006, AC-008, and the Postgres side of AC-001, AC-003, AC-005 and AC-007: `src/lib/ledger/gate.integration.test.ts` on the local stack (7 tests).
- AC-007 and AC-009: `ledger-decider.test.ts`.
- Mutation check: these each fail the matching tests:
  - a late CI run that still counts;
  - recording runs on another commit;
  - using the last-seen attempt instead of the highest;
  - ignoring failures.
- Mutation check (Codex review round): dropping the producer from the stream key fails AC-010. Ignoring eligibility fails the base-change and policy-change tests. Accepting stale snapshots fails both AC-011 tests. Removing the write guard fails AC-012.
- Not mutation-checked: removing the PR-row lock in SQL. Re-applying a changed migration needs a fresh local database. AC-006 runs 8 concurrent starts against the real lock.
- Existing tests changed (fixtures only, no assertions):
  - the fake PRs gain `baseSha`/`baseRepoId`;
  - the two-repo test gives its second repo its own GitHub id, since the ledger keys repos by id;
  - the T-006 integration runner gets the store;
  - two T-005 evidence fixtures in `ledger.integration.test.ts` gain `producer_app_id: 15368`, so they keep testing the duplicate and the foreign key instead of the new rule that CI rows need a producer.
