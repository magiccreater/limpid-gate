# Working state

Updated: 2026-12-10 by Claude

- **Goal**: ship Limpid Gate for the AWS "Amplify Your Ideas" hackathon (submit 2027-01-13).
- **Current task**: T-005 (ledger schema) in review. T-004 done (PR #6, follow-up PR #8).
- **Confirmed facts**:
  - Local stack: ledger tables are owned by `amplify_admin`; `service_role` has no TRIGGER privilege, so it can't drop or disable the append-only triggers. Refused Data API calls return `42501` (403 signed in, 401 anon).
  - GitHub App "Limpid Gate" (id 6143323) is installed on `limpid-gate-demo` only; the demo `main` requires `limpid/gate` from it.
  - PRs #1–#4 are merged; `main` passes lint, typecheck, 42 tests and build.
  - The gate is a stateless spike: it reconciles from GitHub's current state on every event and fails closed (pending) for forks and for commits with more than 1,000 check runs.
  - All three agents post on GitHub as `magiccreater`, so reviews are comments with the verdict in the first line.
- **Discarded hypotheses** (and why):
  - Trusting `check_run.pull_requests[].head.sha`: it's a snapshot; the gate reads the PR's head with `GET /pulls/{n}`.
- **Assumptions**:
  - The demo's coding agent is an OpenAI-family model; reviewers are Claude and Nova.
- **Current blocker**: none
- **Next action**: Codex and Gemini review T-005; with Chintan's go-ahead, deploy the migrations to preview and re-run the access checks there; then T-006 (webhook dedupe and outbox).
