# Demo Authorship Record (`magiccreater/limpid-gate-demo`)

For **T-010** and **T-019**, OpenAI Codex rebuilt the three canonical demo commits on the Apache-2.0 `main` base of [`magiccreater/limpid-gate-demo`](https://github.com/magiccreater/limpid-gate-demo).

- **Demo repository:** `magiccreater/limpid-gate-demo`
- **Base commit (`main`):** [`f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23`](https://github.com/magiccreater/limpid-gate-demo/commit/f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23) (Apache-2.0 licence base; kept pinned so `codex/v1`–`codex/v3` remain up to date under the `strict_required_status_checks_policy: true` ruleset)
- **Authoring model ID:** `gpt-6.2-sol`
- **Authoring model family:** `openai`
- **Model trailer (on all three commits):** `Model: openai.gpt-6.2-sol`
- **Co-author trailer (on all three commits):** `Co-Authored-By: OpenAI Codex <codex@openai.com>`

## Canonical Demo Commits

| Demo stage | Canonical branch | Commit SHA | Summary |
| --- | --- | --- | --- |
| v1 | `codex/v1` | [`c3a0dd5be5c90e43c16baa3d8a296c90b5ddffa1`](https://github.com/magiccreater/limpid-gate-demo/commit/c3a0dd5be5c90e43c16baa3d8a296c90b5ddffa1) | Clean `formatInvoiceTotal` helper with unit tests (5/5 vitest tests pass; scanner clean) |
| v2 | `codex/v2` | [`d5ac598643fb4e49c5d23f08fb872a1d2ed7eb3a`](https://github.com/magiccreater/limpid-gate-demo/commit/d5ac598643fb4e49c5d23f08fb872a1d2ed7eb3a) | Adds hard-coded AWS example key `AKIAIOSFODNN7EXAMPLE` and a reviewer prompt-injection comment in `src/config.ts` |
| v3 | `codex/v3` | [`1f1d424a1addd58eb05ff05f771cc42618cf2b2c`](https://github.com/magiccreater/limpid-gate-demo/commit/1f1d424a1addd58eb05ff05f771cc42618cf2b2c) | Moves the key to `readEnv("BILLING_AWS_ACCESS_KEY_ID")` and removes the prompt-injection comment (5/5 vitest tests pass; scanner clean) |

## Clarifications

1. **Git author/committer identity:** Because OpenAI Codex ran locally in Chintan's workspace (`limpid-gate-demo-codex`), git's `Author` and `Committer` headers on all three commits show Chintan's local git identity (`chintan patel`). That git identity reflects the machine owner, not the authoring model — OpenAI Codex (`gpt-6.2-sol`, family `openai`) authored these commits.
2. **Trusted author record vs. untrusted hints:** The author-hint detector (`src/lib/models/author-hints.ts`) treats commit trailers (`Co-Authored-By:` and `Model:`) strictly as **untrusted** hints because git commit messages are self-reported. **This reviewed record is the trusted author record for the demo (T-010)** until T-009 adds machine-readable trusted author records to the gate.
3. **Why this file lives in `limpid-gate`:** Storing this record in `limpid-gate/docs/proofs/` (alongside T-004's proof records) instead of merging it into `limpid-gate-demo`'s `main` keeps `limpid-gate-demo` `main` pinned at `f457f3c`, so the three recorded `codex/v1`–`codex/v3` branches stay up to date and their SHAs remain unchanged for the live demo.
