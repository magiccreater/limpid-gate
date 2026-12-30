# Tasks

Format: `- [ ] T-001 · Title · files/area · since YYYY-MM-DD · notes`
Keep Done to the last 20 items; move older ones to `memory/archive.md`.
Owners follow the table in `AGENTS.md`. Exit checks come from the plan's schedule.

## In progress

- [ ] T-013 · Sign-in, install flow and `.limpid.yml` policy loading · Claude (backend), Gemini (screens) · since 2026-12-27 · Merged: policy loading (#32), follow-ups (#33), sign-off backend (#35). Screens (#37), GitHub sign-in (#38). Follow-ups #39–#41, #43, #44 and #47. Deployed to preview; sign-in works there. Left: a full sign-off on preview, which needs two passing live reviews. Exit: a friend installs it on their repo without help; record the install time for the article.
- [ ] T-023 · Verify preview security, scheduled drain, failed delivery recovery and release evidence · Claude · Code merged in #31, #42 and #45 (hourly, because Amplify Basic pauses a backend after 100 BCU-hours a month) and deployed to preview. Left: set `LIMPID_DRAIN_SECRET` and `LIMPID_APP_URL`, and check it live. Wait until live reviews work: turning it on re-checks demos #5–#7.

- [ ] T-027 · Weak-crypto gate rule: MD5, SHA-1, hard-coded keys block the merge; RSA, ECC/DH warn by default · `src/lib/scanner/weak-crypto.ts`, `src/lib/gate/`, `src/lib/review/scan-evidence.ts` · Claude · since 2026-12-29 · Jira LAW-25. PR open for review; touches Gemini's scanner and the shared contracts. Target merge before the Jan 9 freeze.

## Blocked

- [ ] T-022 · Live check of grounded findings · Claude · Re-run demos #5–#7. Blocked: AWS refuses every Bedrock call from the account (Error 002) since 2026-12-19; support case open.

## Todo

- [ ] T-026 · Reviews through OpenRouter when Bedrock refuses the account · Claude · `.ai/specs/T-026/spec.md` · Merged in #48 and deployed; the key is set on preview. Chintan decided on 2026-12-29 to use free models only, so preview still names the Bedrock pair. Left: test the free models, add routes for the two chosen, then one live check.

- [ ] T-028 · Skip model reviews of a change a scan already blocks · Claude · `.ai/specs/T-028/spec.md` · Off by default. Left: Gemini review, merge.
- [ ] T-014 · Video and article · `docs/notes/` · Gemini drafts, Claude fact-checks, Chintan records and publishes · Fill every TODO with measured numbers. Measured so far (T-004, two smoke runs): the gate was first observed pending 3.9 s and 4.8 s after GitHub acknowledged the update; ledger and sign-off invalidation not yet measured.

## Done

- [x] T-025 · Retry in minutes when only running reviews hold the review budget · Claude · #29
- [x] T-024 · Demo v4 on the dashboard · #28
- [x] T-012 · Per-visitor replay · #26
- [x] T-011 · Read-only dashboard · #25
- [x] T-009 · Trusted author and two independent reviewer families · #24
- [x] T-020, T-021 · Hard review budget; interrupted replies rejected · #23
- [x] T-008 · In-app review jobs with two Bedrock reviewers · #20–#22
- [x] T-007 · Gate evaluator over the ledger · #15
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
