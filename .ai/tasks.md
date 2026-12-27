# Tasks

Format: `- [ ] T-001 · Title · files/area · since YYYY-MM-DD · notes`
Keep Done to the last 20 items; move older ones to `memory/archive.md`.
Owners follow the table in `AGENTS.md`. Exit checks come from the plan's schedule.

## In progress

- [ ] T-025 · Retry in minutes when only running reviews hold the review budget · `src/lib/review/`, `migrations/` · Claude · since 2026-12-27 · In review on `claude/budget-defer`. Follow-up to finding 1 on #23.

- [ ] T-011 · Dashboard: PR timeline and evidence ledger · `src/app/` · Codex · In review on codex/dashboard. Read-only sign-off until T-013.

- [ ] T-024 · Validate non-finite tax rates and simplify credential handling on a new demo revision · Codex · Pushed codex/v4 at 6d3646e without opening a paid review. Gemini reviewed. Claude review pending.

- [ ] T-009 · Author-family detection and quorum · `src/lib/gate/` · Codex · Tests 6, 7 and 9. Codex branch codex/author-quorum on #23. Trusted server catalog and independent reviewer checks in review.

- [ ] T-020 · Guard reviewer spend before dispatch and contain settlement overages · Codex · since 2026-12-18 · #21 at 6dc6957. See specs/T-020/spec.md.
- [ ] T-021 · Reject interrupted Bedrock reviews even with valid JSON · Codex · since 2026-12-18 · #22 at 5b3d949. Retain metering.
- [ ] T-022 · Require grounded review findings on the current diff · Codex · since 2026-12-18 · Reproduce demo #6 and keep #5 blocked. Never convert an unsupported failure into a pass.

- [ ] T-007 · Gate evaluator over the ledger with attempt numbers · `src/lib/gate/` · Codex · since 2026-12-14 · Tests 2–5 and 10: stale on push or policy change, latest attempt wins, late results never green, pending blocks. Branch `claude/t007-gate-evaluator`.

## Blocked

## Todo

Codex takes over remaining implementation and draft work from Claude and Gemini on 2026-12-18. Existing PRs retain their authors. Claude and Gemini independently review Codex changes. Chintan owns final publication and merge decisions.

- [ ] T-023 · Verify preview security, scheduled drain, failed delivery recovery and release evidence · Claude · Recovery, logging and the map of all 12 adversarial checks are in review on `claude/t023-recovery`. Left: check on the deployed preview.

- [ ] T-008 · Lambda review worker with two Bedrock reviewers · `functions/` · Codex · #20–22. Schema-validated JSON, invalid output or timeout = fail (test 8), server-side allow-list of reviewer model ids, daily budget cap, cost metering. Uses `src/lib/scanner` and `src/lib/models`.
- [ ] T-012 · In review on codex/replay · Per-visitor replay of a recorded real run, and the "watch it go stale" button · `src/app/` · Codex · Test 12: public mode can't write check runs and stops at the budget cap.
- [ ] T-013 · Sign-in, install flow and `.limpid.yml` policy loading · Claude (backend), Gemini (screens) · Policy loading is in review on `claude/t013-policy-file`. Left: sign-in, install flow, sign-off. · Exit: a friend installs it on their repo without help; record the install time for the article.
- [ ] T-014 · Video and article · `docs/notes/` · Codex completes Gemini’s drafts, Chintan records and publishes, Codex fact-checks the draft against the demo run and measured costs · Fill every TODO with measured numbers. Measured so far (T-004, two smoke runs): the gate was first observed pending 3.9 s and 4.8 s after GitHub acknowledged the update; ledger and sign-off invalidation not yet measured.

## Done

- [x] T-017 · Author-family hints and contracts · #14 and #16
- [x] T-018 · Competitive analysis · #17 and #19
- [x] T-019 · Demo branch coordination · #18
- [x] T-010 · Canonical demo commits · live SHAs match docs/proofs/demo-authorship.md in #18

- [x] T-006 · Webhook dedupe and reconcile jobs · `src/lib/github/webhook-handler.ts`, `src/lib/gate/jobs.ts`, `src/lib/ledger/store.ts`, `migrations/` · Claude · PR #10, reviewed by Gemini and Codex. Adversarial test 11 passes; the whole webhook answers within 8 s and a stalled worker can't publish after its lease. Follow-up: schedule the drain endpoint and redeliver GitHub's failed deliveries.
- [x] T-005 · Ledger schema and migrations with RLS · `migrations/`, `src/lib/ledger/` · Claude · PR #9, reviewed by Gemini and Codex. Adversarial test 1 passes on the local stack. Deploying the migrations to preview needs Chintan's go-ahead.
- [x] T-003 · Install god-of-code-kit and seed the project brain · `.ai/`, `.claude/`, `AGENTS.md`, `GEMINI.md` · Claude · PR #5.
- [x] T-004 · Prove GitHub refuses the merge on the demo repo · `scripts/t004/`, demo ruleset · Claude · PR #6, reviewed by Codex. Two live runs on `limpid-gate-demo`: the merge was refused with HTTP 405 "Required status check limpid/gate is in progress"; the script first observed the gate pending 3.9 s and 4.8 s after GitHub acknowledged the update. Records in `docs/proofs/`.
- [x] T-001 · Deterministic diff scanner · `src/lib/scanner/` · Gemini · PR #1, reviewed by Claude, 13 tests.
- [x] T-002 · Model-family registry · `src/lib/models/` · Gemini · PR #2.
- [x] T-015 · Enforcement spike: webhook route, App client, reconcile-from-current-state gate · Claude · PR #4, reviewed by Gemini and Codex, 42 tests on main. Advisory only: keep the CI checks themselves required until T-005–T-007 land.
- [x] T-016 · Article notes and video script draft · `docs/notes/` · Gemini · PR #3.
