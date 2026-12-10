# Working state

Updated: 2026-12-10 by Claude

- **Goal**: ship Limpid Gate for the AWS "Amplify Your Ideas" hackathon (submit 2027-01-13).
- **Current task**: T-003 (install the kit). Next up for Claude: T-004 then T-005.
- **Confirmed facts**:
  - PRs #1–#4 are merged; `main` passes lint, typecheck, 42 tests and build.
  - The gate is a stateless spike: it reconciles from GitHub's current state on every event and fails closed (pending) for forks and for commits with more than 1,000 check runs.
  - All three agents post on GitHub as `magiccreater`, so reviews are comments with the verdict in the first line.
- **Discarded hypotheses** (and why):
  - Trusting `check_run.pull_requests[].head.sha`: it's a snapshot; the gate reads the PR's head with `GET /pulls/{n}`.
- **Assumptions**:
  - The demo's coding agent is an OpenAI-family model; reviewers are Claude and Nova.
- **Current blocker**: none
- **Next action**: get T-003 reviewed and merged, then T-004.
