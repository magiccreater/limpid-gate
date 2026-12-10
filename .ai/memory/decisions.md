# Decision log

Newest first. One entry per decision; never rewrite old entries — supersede them.

<!-- Template
## D-001 · YYYY-MM-DD · Short title
- **Context**: what forced a choice
- **Options**: A / B / C
- **Decision**: chosen option
- **Why**: one or two lines
- **Consequences**: what this commits us to; what to watch
- **Status**: accepted | superseded by D-00X
-->

## 2026-12-10 · Build Limpid Gate with god-of-code-kit installed
Installed the kit in shared mode so Claude and Gemini use the same project brain, task board, checks and review subagents. The repo's own `AGENTS.md` rules (ownership, worktrees, GitHub reviews) win where the kit's defaults differ; `GEMINI.md` says so outside the kit block. The kit is development tooling, not product code, so the app is still built from scratch for the hackathon.

## 2026-12-09 · The gate reconciles from GitHub's current state
Every event re-reads the PR head and all check runs and publishes only on disagreement, then re-reads, so delivery order and races converge. Replaced by the ledger evaluator in T-007.
