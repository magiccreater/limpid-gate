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

## 2026-12-30 · RSA and elliptic-curve findings warn by default (T-027)
- **Context**: with one weak-crypto setting on block, adding an ordinary RS256 or Ed25519 line blocked the merge, and no repo could opt out.
- **Decision**: Chintan chose warn. RSA, elliptic-curve and Diffie-Hellman findings get their own stream, `limpid-quantum`, judged by `GatePolicy.quantumCrypto` (server default warn). `scans.quantum_crypto: block` raises it.
- **Why**: a separate stream keeps MD5, SHA-1 and hard-coded keys blocking, and still needs no migration.
- **Consequences**: refines the entry below, which now covers only MD5, SHA-1 and hard-coded keys.
- **Status**: accepted

## 2026-12-29 · The weak-crypto scan is its own pattern-scan stream (T-027)
- **Context**: weak-crypto findings must block by default while risky patterns only warn, and a new evidence kind needs a migration.
- **Decision**: record them as `pattern_scan` from source `limpid-crypto`, judged by `GatePolicy.weakCrypto`, which the server sets to block wherever it runs scans. `.limpid.yml` can only raise it.
- **Why**: no migration before the freeze, and the stream can't be relaxed by the risky-pattern setting.
- **Consequences**: the server policy version changes on deploy, so open PRs are scanned again. No inline ignore marker.
- **Status**: accepted

## 2026-12-10 · Build Limpid Gate with god-of-code-kit installed
Installed the kit in shared mode so Claude and Gemini use the same project brain, task board, checks and review subagents. The repo's own `AGENTS.md` rules (ownership, worktrees, GitHub reviews) win where the kit's defaults differ; `GEMINI.md` says so outside the kit block. The kit is development tooling, not product code, so the app is still built from scratch for the hackathon.

## 2026-12-09 · The gate reconciles from GitHub's current state
Every event re-reads the PR head and all check runs and publishes only on disagreement, then re-reads, so delivery order and races converge. Replaced by the ledger evaluator in T-007.

## 2026-12-10 · Codex is the third, independent reviewer
Codex (an OpenAI model) owns no code. It reviews every PR alongside the other builder and is required on gate, API, migration, worker and contract changes. Its PR #4 findings (delivery order, races) shaped the reconcile design. Three agents from three model families mirror the quorum rule the product enforces.
