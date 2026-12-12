---
id: T-005
type: feature
title: Evidence ledger schema and migrations with RLS
risk: high            # low | normal | high (payments, auth, money, migrations, concurrency)
status: done
---

# T-005 · Evidence ledger schema and migrations with RLS

## Why
The gate is a stateless spike: it re-reads GitHub on every event and keeps no record. The product's promise is an auditable ledger: which evidence, on which exact revision, under which policy, led to which decision and sign-off. The later tasks (webhook dedupe T-006, the ledger evaluator T-007, the review worker T-008) all need tables to write to. Adversarial test 1 in `.ai/testing.md` requires that a forged browser write to `evidence` or `gate_decisions` is denied.

## What
One new migration in `migrations/`, creating the plan's data model in `public` on the Amplify Gen 3 managed Postgres:
`installations`, `installation_members`, `repos`, `pull_requests`, `revisions`, `evidence`, `gate_decisions`, `signoffs`, `webhook_deliveries`, `usage`.
- **Writes are server-only.** No table grants `insert`, `update` or `delete` to `anon` or `authenticated`. Our server code writes as `service_role` (SigV4, bypasses RLS).
- **Reads are per installation.** Signed-in users may `select` the rows of installations they are members of (`installation_members`), and nothing else. `anon` gets no grants at all.
- **The ledger is append-only.** Triggers refuse `update` and `delete` on `gate_decisions` and `signoffs` for every role, `service_role` included. `evidence` may change only while its status is `pending` or `running`; a finished attempt is frozen.
- **Constraints the gate relies on:** `revisions` unique on `(pr_id, head_sha, base_sha, policy_version)`; `evidence` unique on `(revision_id, kind, source, attempt_num)` with `attempt_num >= 1`; enum-like checks on `kind`, `status` (`pending` → optional `running` → `pass`/`fail`/`error`; a result that arrives complete, such as a CI check, may go straight from `pending` or be inserted final; never backwards; no separate verdict column) and `decision`; SHAs are 40 lowercase hex.
- **Every ledger table carries `installation_id`,** kept consistent with its parent by composite foreign keys (a revision can't claim another installation than its PR's), so each read policy is one indexed membership check.
- An integration test file that proves the access rules through the Data API on the local stack.

## Out of scope
- Writing to these tables from the webhook route or worker (T-006, T-007, T-008).
- Server-assigned attempt numbering and the evaluator's locking (T-007). This task adds only the uniqueness and check constraints that make it possible.
- The outbox table (T-006). A `model_families` table: the registry stays in code (`src/lib/models`), server-side, never from input.
- Deploying the migration to the `preview` environment. That's a separate step with Chintan's go-ahead, after review.
- Sign-in UI and adding users to `installation_members` (T-013).

## Requirements
- FR-001: The migration MUST create the ten tables above in `public`, with RLS enabled on each.
- FR-002: `anon` and `authenticated` MUST NOT be able to insert, update or delete any row of any of these tables through the Data API.
- FR-003: A signed-in member of an installation MUST be able to read that installation's repos, pull requests, revisions, evidence, gate decisions and sign-offs; a signed-in non-member MUST see none of them; `anon` MUST see nothing.
- FR-004: `gate_decisions` and `signoffs` MUST refuse `update` and `delete` for every role, including `service_role`.
- FR-005: An `evidence` row whose status is final (`pass`, `fail`, `error`) MUST refuse `update` and `delete`; a `pending` or `running` row MAY be updated by `service_role`.
- FR-006: The database MUST reject a duplicate revision `(pr_id, head_sha, base_sha, policy_version)`, a duplicate evidence attempt `(revision_id, kind, source, attempt_num)`, an `attempt_num` below 1, a malformed SHA, values outside the allowed `kind`, `status` and `decision` sets, and a child row whose `installation_id` differs from its parent's.
- FR-007: `webhook_deliveries.delivery_id` MUST be the primary key, so a second insert of the same delivery fails.
- FR-008: `db lint --level error` MUST report nothing for the schema.
- FR-009: A ledger row MUST NOT be movable onto another commit, PR or repo: `revisions` refuse every update, and the identity columns of `pull_requests`, `repos` and `installations` refuse changes. (code-reviewer, 2026-12-10)
- FR-010: The database MUST stamp `created_at`, `evaluated_at`, `signed_at` and `completed_at` itself, ignoring caller values. (code-reviewer)
- FR-011: Evidence MUST only move forward (`running` never back to `pending`), and its `model_id` and `producer_app_id` MUST NOT change. A person signs off a revision at most once. (code-reviewer)
- FR-012: Privileges MUST be explicit: `anon` none, `authenticated` only `select` (never on `webhook_deliveries`), `service_role` no `truncate`; `truncate` on the ledger is refused even for the table owner. (code-reviewer)
- FR-013: A GitHub repo MUST be registrable again under a replacement installation. Repo uniqueness is per installation, `(installation_id, github_repo_id)`; the old row and its history stay in the old installation's RLS boundary. (Codex review of PR #9, 2026-12-12)

## Acceptance criteria
- AC-001 (FR-002): Given a signed-in user who is a member of installation I, when they insert into `evidence` or `gate_decisions` for I through the Data API, then the request is refused and no row is written. The same holds for `anon`. (Adversarial test 1.)
- AC-002 (FR-002): Given a signed-in member, when they update or delete an existing `evidence`, `gate_decisions` or `installation_members` row through the Data API, then 0 rows change.
- AC-003 (FR-003): Given rows written by `service_role` for installations I and J, when member A of I reads `evidence`, `gate_decisions`, `revisions` and `pull_requests`, then A sees I's rows and none of J's; non-member B sees none; `anon` is refused.
- AC-004 (FR-004): Given a `gate_decisions` row and a `signoffs` row, when `service_role` updates or deletes them, then the database refuses with an append-only error.
- AC-005 (FR-005): Given an `evidence` row with status `running`, when `service_role` sets it to `pass`, then it succeeds; when `service_role` then updates or deletes it, then the database refuses.
- AC-006 (FR-006): Given an existing revision and evidence attempt, when `service_role` inserts the same revision key, the same attempt key, `attempt_num = 0`, a 39-character SHA, `kind = 'vibes'`, or a revision whose `installation_id` differs from its PR's, then each insert is refused.
- AC-007 (FR-007): Given a recorded delivery id, when `service_role` inserts it again, then the insert is refused.
- AC-008 (FR-001, FR-008, FR-012): Given the migrations applied to the local stack, when `db lint --level error` runs, then it reports no errors; every table has `relrowsecurity = true`; privileges match FR-012; the tables are owned by the platform admin, not `service_role`; and `truncate` on `gate_decisions`, `signoffs`, `evidence` and `revisions` is refused.
- AC-009 (FR-009): Given a revision and its PR, when `service_role` changes the revision's SHAs or policy version, or the PR's number or repo, or a repo's or installation's GitHub id, then each update is refused; updating a PR's `current_head_sha` and `state`, and a repo's `policy_version`, still succeeds. (test_ac_009)
- AC-010 (FR-010): Given inserts with a backdated `evaluated_at`, `signed_at`, `created_at` and `completed_at`, then the stored times are the database's own. (test_ac_010)
- AC-012 (FR-013): Given repo R of installation J with a PR, when `service_role` registers R's GitHub id under a new installation N, then it succeeds and a second registration under N is refused; a member of N sees only the new binding and none of J's PRs or revisions, and a member of J still sees J's history and not N's binding. (test_ac_012)
- AC-011 (FR-011): Given a running evidence row, when `service_role` sets it back to pending or changes its `model_id`, then both are refused; a second sign-off by the same user on the same revision is refused. (test_ac_005_ac_011, test_ac_006)

## Edge cases
- A user who is a member of two installations sees both, and only those.
- Removing a member (by `service_role`) removes their read access at once; no cached grant.
- `signoffs` are bound to a revision: a sign-off on an old revision never applies to a new one. That's enforced by the evaluator (T-007); the schema just stores `revision_id`.
- Late results: an older attempt's row can still be inserted (for audit). The uniqueness on `attempt_num` keeps attempts distinct; "only the latest counts" is T-007.
- Cascades: deleting an installation must not silently delete ledger rows. Foreign keys use `on delete restrict` for the ledger tables.

## Non-functional
- Security: no `SECURITY DEFINER` functions in `public`; the membership check used by policies is a plain `exists` subquery over `installation_members`, whose own policy only lets a user see their own memberships. Every policy wraps `auth.uid()` as `(select auth.uid())`, and the columns policies filter on are indexed.
- Performance: none beyond indexes on foreign keys and on `installation_members (user_id)`. Measured later in T-007.

## Dependencies and access
- Docker (available: 29.10) for the local Amplify stack. `@aws-amplifygen3/*` SDK packages are already dependencies; nothing new.
- No cloud access for this task: the migration is not deployed until reviewed and Chintan says go.

## Rollback
- Local: `aws amplifygen3 local reset` (Chintan's go-ahead first; it wipes local data).
- Deployed (after a later deploy): there are no down migrations. A new migration drops the ten tables. They hold only test data until T-006–T-008 write to them, so dropping loses nothing real. The spike's reconcile path doesn't read these tables, so the gate keeps working either way.

## Reviewers
- Codex (required: migrations, third family) and Gemini.

## Open questions
- none

## Answers
- 2026-12-10 · Chintan: "you can continue ur work" after T-005 was named as next (ledger schema with RLS). Schema changes in this task are part of the agreed plan.

## Tasks
- [x] 1. Write the migration: tables, constraints, indexes, grants, RLS policies, append-only triggers.
- [x] 2. Start the local stack and apply it; run `local db lint --level error` and the RLS check query.
- [x] 3. Write `src/lib/ledger/ledger.integration.test.ts` (runs only with `LIMPID_DB_TESTS=1`) covering AC-001 to AC-007 through the Data API as A, B, anon and `service_role`.
- [x] 4. Run lint, typecheck, unit tests, build, and the integration tests. Delete the test users.
- [x] 5. code-reviewer subagent on the diff (request-changes: 1 high, 2 med, 4 low); all fixed in a second migration `20261210034256_harden_evidence_ledger.sql`. Open the PR for Codex and Gemini.

## Convergence
Converged 2026-12-10 (Claude).
- FR-001–FR-012 each map to a test: AC-001 `test_ac_001`, AC-002 `test_ac_002`, AC-003 `test_ac_003` and `test_ac_003b` (removal), AC-004 `test_ac_004`, AC-005 `test_ac_005`, AC-006 `test_ac_006`, AC-007 `test_ac_007`, AC-008 `test_ac_008` (catalog), AC-009 `test_ac_009`, AC-010 `test_ac_010`, AC-011 `test_ac_005_ac_011` and `test_ac_006`, AC-012 `test_ac_012` (added 2026-12-12, proved on disposable PostgreSQL 16 with SQL; the Data API run is still to do). 11/11 pass on the local stack; `db lint --level error` is empty.
- Edge cases covered: a member of two installations sees both (A in I and K); removal takes effect at once; a member sees only their own memberships; `usage` is isolated; every child table refuses a cross-installation parent.
- Mutation check: five deliberate breaks (browser insert grant and policy on evidence; no append-only trigger on gate_decisions; editable revisions; caller-set decision time; TRUNCATE for service_role) each turned the matching test red; all restored.
- Decided, not built: the link from `installation_members.user_id` to `auth."user"` stays (the platform documents it as supported); `signoffs.user_id` has no such link, so the audit row outlives the account.
- code-reviewer re-review at d2798f2: approve-with-fixes (3 low, test-only plus one spec clarification), all fixed: exact grant sets, no PUBLIC grants, no TRIGGER/REFERENCES for service_role, every guard trigger present and enabled (a disabled `revisions_no_truncate` now fails AC-008), `producer_app_id` immutability tested, a future-dated time is ignored; pending → final without `running` is allowed by design.
- Not yet proved on a deployed backend: the migrations are applied only to the local stack.
