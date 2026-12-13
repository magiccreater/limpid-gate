# Competitor Landscape — AI PR Review Tools vs. Limpid Gate

> **Verified:** 2026-12-14 against each vendor's official documentation.
> **Purpose:** Keep the hackathon article's opening 30 seconds honest and defensible. Never claim competitors "only leave comments" or "can't block merges" when several of them *can* post GitHub check runs or optional approvals. State precisely what they do today and where the real gap is.

---

## 1. Side-by-Side Comparison (as of 2026-12-14)

| Tool | What it does well today | Merge-blocking mechanism | Cross-family quorum (excludes author family)? | Revision + policy-bound ledger & anti-resurrection? |
|---|---|---|---|---|
| **CodeRabbit** | Automated PR summaries, line-by-line reviews, multi-repo context, built-in & custom natural-language **Pre-Merge Checks**, optional auto-approval when comments resolve and pre-merge checks pass. | Posts a GitHub Check Run (`CodeRabbit`) or commit status; teams can mark it required in branch protection / rulesets. Skipped reviews default to passing. | **No.** Single-vendor internal LLM orchestration; no requirement for two distinct non-author model families. | **No.** Relies on GitHub check runs per commit; no append-only `(head_sha, policy_hash)` ledger or human sign-off invalidation across policy changes. |
| **GitHub Copilot Code Review** | Native GitHub PR review with inline suggestions and severity ratings. Optional admin toggle allows Copilot to submit formal **Approve** reviews (optionally path-scoped) that count toward merge requirements and auto-dismiss on new pushes. | **Comment-only by default** (does not satisfy required approvals unless org/repo admins explicitly enable Copilot approvals). | **No.** Single vendor; cannot exclude the coding agent's own model family or require a second independent family. | **No.** Uses GitHub's native PR review dismissal on push (commit-only, not bound to policy hash, CI checks, deterministic scans, or monotonic attempt numbers). |
| **Graphite (Graphite Agent, formerly Diamond + Merge Queue)** | End-to-end stacked-PR workflow (`gt` CLI), codebase-aware AI review (**Graphite Agent** + Chat), and a **stack-aware merge queue** that rebases and tests stacks concurrently to keep `main` green. | Integrates with GitHub status checks and required reviews to gate entry into the merge queue. | **No.** Single AI review agent; does not enforce multi-family model separation from the PR's authoring agent. | **No.** Focuses on merge-queue throughput and trunk freshness, not an append-only cross-model evidence ledger. |
| **Qodo Merge (formerly PR-Agent)** | Open-source/hosted PR review, ticket fulfillment, and custom YAML **PR Compliance Checklists** (`pr_compliance_checklist.yaml`) that flag violations via PR comments and labels. | Advisory comments/labels by default; teams enforce blocking by running Qodo in CI (e.g. GitHub Actions) and marking that job required in branch protection. | **No.** Single configured model per run; no author-family exclusion or cross-family quorum gate. | **No.** Stateless per-run PR comments/labels/CI checks; no revision-locked audit ledger or attempt-fenced anti-resurrection. |
| **Greptile** | Full-codebase-indexed AI PR reviewer with configurable `strictness` (1–3), `commentTypes`, `.greptile/files.json` scoping, and a 0–5 **Confidence Score**. | Optional GitHub status check (`"statusCheck": true` in `.greptile/config.json`) that can be marked required in branch protection; unresolved threads also block if conversation resolution is required. | **No.** Single-vendor reviewer; no cross-family quorum or author-family separation. | **No.** Per-commit status check + PR comment; no unified ledger binding CI, deterministic secret/prompt-injection scans, policy hash, and human sign-off. |
| **Limpid Gate** | **Merge gate and append-only evidence ledger** (not another comment bot). Combines customer CI, deterministic secret + prompt-injection diff scanning, two independent non-author Bedrock model families, and explicit human sign-off into one required check (`limpid/gate`). | Single required GitHub Check Run (`limpid/gate`) backed by a PostgreSQL ledger with row-locked transactions and monotonic attempt numbers. | **Yes.** Requires ≥ 2 distinct non-author model families (canonical server-side family registry; strips cross-region/version aliases). | **Yes.** Every piece of evidence and human sign-off is bound to `(head_sha, policy_hash)`. A new push or policy change invalidates prior proof; a late result from an older attempt can never restore green. |

---

## 2. What to Say in the Article's First 30 Seconds (Defensible Claim)

> **Draft positioning (holds up against all five competitors):**
>
> Tools like **CodeRabbit**, **GitHub Copilot Code Review**, **Graphite Agent**, **Qodo Merge**, and **Greptile** already leave good AI review comments—and several of them can post a GitHub status check or optional approval.
>
> **None of them solve the AI self-review and stale-proof problem.** When an AI coding agent writes a pull request, you shouldn't let the same model family grade its own homework, and you shouldn't rely on scattered PR comments or commit-only review dismissals as your merge proof.
>
> **Limpid Gate** isn't another comment bot—it's the **revision-bound merge gate and audit ledger** behind `limpid/gate`. It refuses to merge until one exact `(commit SHA, policy hash)` has fresh customer CI, a clean deterministic secret and prompt-injection scan, structured pass verdicts from **two different non-author model families** on Amazon Bedrock, and an explicit human sign-off. Push one new commit—or change the policy—and every piece of old proof goes stale, while monotonic attempt numbers ensure a late result from an older run can never flip the gate back to green.

---

## 3. Claims to Avoid (Fact-Check Guardrails for T-014)

- **Do NOT say:** *"Other AI reviewers can't block merges."*
  - **Why:** CodeRabbit (`CodeRabbit` check run + Pre-Merge Checks), Greptile (`statusCheck: true`), Qodo (via GitHub Actions required check), and Copilot (when org admins opt in to Copilot approvals) can all participate in blocking merges.
- **Do NOT say:** *"Only Limpid Gate dismisses approvals on new pushes."*
  - **Why:** GitHub's native branch protection ("Dismiss stale pull request approvals when new commits are pushed") already does that for PR reviews (including Copilot approvals). Our difference is binding **the full evidence tuple** (CI + deterministic scan + 2 non-author model families + policy hash + human sign-off) with **monotonic attempt fencing** in an append-only ledger.
- **Do say:** Limpid Gate **complements** existing AI reviewers—its evidence schema is designed so verdicts from tools like CodeRabbit or Copilot can count as evidence inputs alongside Bedrock reviewers, rather than forcing teams to rip out their reviewer.

---

## 4. Dated Sources (Checked 2026-12-14)

1. **CodeRabbit** — Official documentation and configuration reference (check runs / commit status, Pre-Merge Checks, auto-approval settings):
   - https://docs.coderabbit.ai/ (HTTP 200, checked 2026-12-14)
   - https://docs.coderabbit.ai/reference/configuration (HTTP 200, checked 2026-12-14)
2. **GitHub Copilot Code Review** — Official GitHub documentation (comment-only default, optional admin-enabled Copilot approvals with push dismissal):
   - https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/code-review (HTTP 200, checked 2026-12-14)
3. **Graphite (Graphite Agent / formerly Diamond & Merge Queue)** — Official Graphite documentation (stacked PRs, Graphite Agent reviews, stack-aware merge queue):
   - https://graphite.com/docs/graphite-merge-queue (HTTP 200, checked 2026-12-14)
4. **Qodo Merge (formerly PR-Agent)** — Official Qodo documentation (PR compliance checklists, comments/labels, CI/CD status check integration):
   - https://docs.qodo.ai/code-review (HTTP 200, checked 2026-12-14)
   - https://docs.qodo.ai/code-review/pr-command-and-interaction-reference (HTTP 200, checked 2026-12-14)
5. **Greptile** — Official Greptile documentation (`strictness`, `statusCheck`, confidence scores, `.greptile/config.json`):
   - https://www.greptile.com/docs/introduction (HTTP 200, checked 2026-12-14)
