# Working state

Updated: 2026-12-18 by Codex

- **Goal**: ship Limpid Gate for the AWS "Amplify Your Ideas" hackathon (submit 2027-01-13).
- **Current task**: T-011 responsive dashboard approved on codex/dashboard, based on PR #24. Read-only demo repository data. Local checks passed. Additional Nova Pro and Qwen reviews authorized up to US$0.10 estimated combined, no retries. No deployment or merge.
- **Confirmed facts**:
  - Local stack: ledger tables are owned by `amplify_admin`; `service_role` has no TRIGGER privilege, so it can't drop or disable the append-only triggers. Refused Data API calls return `42501` (403 signed in, 401 anon).
  - GitHub App "Limpid Gate" (id 6143323) is installed on `limpid-gate-demo` only; the demo `main` requires `limpid/gate` from it.
  - At 4bdaec0, #9 and #10 are merged. #15 → #20 → #21 → #22 remain open. Codex approved c771ad1 and ff18ca1. Recheck reviews after any head change.
  - The original spike behaved as follows: it reconciles from GitHub's current state on every event and fails closed (pending) for forks and for commits with more than 1,000 check runs.
  - All three agents post on GitHub as `magiccreater`, so reviews are comments with the verdict in the first line.
- **Discarded hypotheses** (and why):
  - Trusting `check_run.pull_requests[].head.sha`: it's a snapshot; the gate reads the PR's head with `GET /pulls/{n}`.
- **Assumptions**:
  - The demo's coding agent is an OpenAI-family model; preview evidence for demo #6 shows Amazon Nova and Qwen.
- **PR #23 verification**: lint, typecheck, build and 190 default tests passed. With local Amplify and the same sources all 224 passed, including 34 integration tests. PostgreSQL 16 migration chain and test/sql/review-overage.sql passed in isolation.
- **Current blocker**: Demo #6 remains split. The demo app can trigger paid model reviews on PR creation.
- **Next action**: Build and verify desktop and mobile dashboard views. Authentication and sign-off writes belong to T-013.
