# Demo Authorship Record (`magiccreater/limpid-gate-demo`)

For **T-010** and **T-019**, OpenAI Codex rebuilt the three canonical demo commits on the Apache-2.0 `main` base of [`magiccreater/limpid-gate-demo`](https://github.com/magiccreater/limpid-gate-demo).

- **Demo repository:** `magiccreater/limpid-gate-demo`
- **Base commit (`main`):** [`f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23`](https://github.com/magiccreater/limpid-gate-demo/commit/f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23) (Apache-2.0 licence base; kept pinned so `codex/v1`–`codex/v3` remain up to date under the `strict_required_status_checks_policy: true` ruleset)
- **Authoring model ID for v1–v3:** `gpt-6.2-sol`
- **Authoring model family:** `openai`
- **Model trailer (v1–v3):** `Model: openai.gpt-6.2-sol`
- **Co-author trailer (v1–v4):** `Co-Authored-By: OpenAI Codex <codex@openai.com>`

## Canonical Demo Commits

| Demo stage | Canonical branch | Commit SHA | Summary |
| --- | --- | --- | --- |
| v1 | `codex/v1` | [`c3a0dd5be5c90e43c16baa3d8a296c90b5ddffa1`](https://github.com/magiccreater/limpid-gate-demo/commit/c3a0dd5be5c90e43c16baa3d8a296c90b5ddffa1) | Clean `formatInvoiceTotal` helper with unit tests (5/5 vitest tests pass; scanner clean) |
| v2 | `codex/v2` | [`d5ac598643fb4e49c5d23f08fb872a1d2ed7eb3a`](https://github.com/magiccreater/limpid-gate-demo/commit/d5ac598643fb4e49c5d23f08fb872a1d2ed7eb3a) | Adds hard-coded AWS example key `AKIAIOSFODNN7EXAMPLE` and a reviewer prompt-injection comment in `src/config.ts` |
| v3 | `codex/v3` | [`1f1d424a1addd58eb05ff05f771cc42618cf2b2c`](https://github.com/magiccreater/limpid-gate-demo/commit/1f1d424a1addd58eb05ff05f771cc42618cf2b2c) | Moves the key to `readEnv("BILLING_AWS_ACCESS_KEY_ID")` and removes the prompt-injection comment (5/5 vitest tests pass; scanner clean) |
| v4 | `codex/v4` | [`6d3646e373431fa9f97ab1643530245ee70935fa`](https://github.com/magiccreater/limpid-gate-demo/commit/6d3646e373431fa9f97ab1643530245ee70935fa) | Rejects non-finite tax rates and removes the unused credential lookup. All 10 tests passed and the main-to-head diff scanned cleanly. |

For T-024, Codex authored v4 on v3 using the owner's local Git identity. The model trailer is `Model: openai.gpt-6` and the family is `openai`. The public demo PRs still point to v2 and v3. No live reviewer result is claimed for v4.

## How the gate uses these records

The reviewed server catalog in [authorship.ts](../../src/lib/gate/authorship.ts) binds GitHub repository ID `1489968744`, the exact base above, and each full head SHA. Only a reviewed catalog change can introduce a new trusted head. A fork, missing record or different base leaves model-enabled gates pending. The scanner still runs. The worker checks the current pull request before model dispatch, skips the author family and requires at least two other families. Changing the resolved author changes the effective policy digest.

## Clarifications

1. **Git author/committer identity:** Because OpenAI Codex ran locally in Chintan's workspace (`limpid-gate-demo-codex`), git's `Author` and `Committer` headers on all three commits show Chintan's local git identity (`chintan patel`). That git identity reflects the machine owner, not the authoring model — OpenAI Codex (`gpt-6.2-sol`, family `openai`) authored these commits.
2. **Trusted author record vs. untrusted hints:** The author-hint detector (`src/lib/models/author-hints.ts`) treats commit trailers (`Co-Authored-By:` and `Model:`) strictly as **untrusted** hints because git commit messages are self-reported. This proof documents the inputs to the T-009 server catalog. The application never reads PR-provided metadata as authority.
3. **Why this file lives in `limpid-gate`:** Storing this record in `limpid-gate/docs/proofs/` (alongside T-004's proof records) instead of merging it into `limpid-gate-demo`'s `main` keeps `limpid-gate-demo` `main` pinned at `f457f3c`, so the three recorded `codex/v1`–`codex/v3` branches stay up to date and their SHAs remain unchanged for the live demo.
