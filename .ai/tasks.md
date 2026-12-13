# Tasks

Format: `- [ ] T-001 · Title · files/area · since YYYY-MM-DD · notes`
Keep Done to the last 20 items; move older ones to `memory/archive.md`.
Owners follow the table in `AGENTS.md`. Exit checks come from the plan's schedule.

## In progress

- [ ] T-006 · Webhook dedupe and reconcile jobs · `src/lib/github/webhook-handler.ts`, `src/lib/gate/jobs.ts`, `src/lib/ledger/store.ts`, `migrations/` · Claude · since 2026-12-10 · Builds on T-005 (PR #9). Adversarial test 11 passes (unit and local stack). Follow-up: schedule the drain endpoint and redeliver GitHub's failed deliveries.
- [ ] T-005 · Ledger schema and migrations with RLS · `migrations/`, `src/lib/ledger/` · Claude · since 2026-12-10 · Two migrations, 11 local integration tests (`LIMPID_DB_TESTS=1`). Adversarial test 1 passes locally. In review; deploying to preview needs Chintan's go-ahead.
- [ ] T-003 · Install god-of-code-kit and seed the project brain · `.ai/`, `.claude/`, `AGENTS.md`, `GEMINI.md` · Claude · since 2026-12-10 · PR from `claude/install-kit`.

## Blocked

## Todo

- [ ] T-007 · Gate evaluator over the ledger with attempt numbers · `src/lib/gate/` · Claude · Depends on T-005. Tests 2–5 and 10: stale on push or policy change, latest attempt wins, late results never green, pending blocks.
- [ ] T-008 · Lambda review worker with two Bedrock reviewers · `functions/` · Claude · Schema-validated JSON, invalid output or timeout = fail (test 8), server-side allow-list of reviewer model ids, daily budget cap, cost metering. Uses `src/lib/scanner` and `src/lib/models`.
- [ ] T-009 · Author-family detection and quorum · `src/lib/gate/` · Claude · Tests 6, 7 and 9. Author family is a hint unless the repo has a trusted author record.
- [ ] T-010 · Demo repo v1/v2/v3 commits authored by an OpenAI-family model · `limpid-gate-demo` · **Codex** (assigned by Chintan 2026-12-10), Gemini coordinates the content · Re-create Gemini's drafts on the `v1`/`v2`/`v3` branches as Codex's own commits in `limpid-gate-demo-codex`. Each commit carries a trailer naming the actual model, and `docs/authorship.md` records the model id, its family and every commit SHA (the trusted author record until T-009 makes it machine-readable). Claude and Gemini review.
- [ ] T-011 · Dashboard: PR timeline and evidence ledger · `src/app/` · Claude
- [ ] T-012 · Per-visitor replay of a recorded real run, and the "watch it go stale" button · `src/app/` · Claude · Test 12: public mode can't write check runs and stops at the budget cap.
- [ ] T-013 · Sign-in, install flow and `.limpid.yml` policy loading · Claude · Exit: a friend installs it on their repo without help; record the install time for the article.
- [ ] T-014 · Video and article · `docs/notes/` · Gemini drafts, Chintan records and publishes, Codex fact-checks the draft against the demo run and measured costs · Fill every TODO with measured numbers. Measured so far (T-004, two smoke runs): the gate was first observed pending 3.9 s and 4.8 s after GitHub acknowledged the update; ledger and sign-off invalidation not yet measured.

## Done

- [x] T-004 · Prove GitHub refuses the merge on the demo repo · `scripts/t004/`, demo ruleset · Claude · PR #6, reviewed by Codex. Two live runs on `limpid-gate-demo`: the merge was refused with HTTP 405 "Required status check limpid/gate is in progress"; the script first observed the gate pending 3.9 s and 4.8 s after GitHub acknowledged the update. Records in `docs/proofs/`.
- [x] T-001 · Deterministic diff scanner · `src/lib/scanner/` · Gemini · PR #1, reviewed by Claude, 13 tests.
- [x] T-002 · Model-family registry · `src/lib/models/` · Gemini · PR #2.
- [x] T-015 · Enforcement spike: webhook route, App client, reconcile-from-current-state gate · Claude · PR #4, reviewed by Gemini and Codex, 42 tests on main. Advisory only: keep the CI checks themselves required until T-005–T-007 land.
- [x] T-016 · Article notes and video script draft · `docs/notes/` · Gemini · PR #3.
