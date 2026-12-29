# Competitor Landscape — AI PR Review Tools vs. Limpid Gate

> **Verified:** 2026-12-14 against each vendor's official documentation.
> **Purpose:** Keep the hackathon article's opening 30 seconds honest and defensible. Never claim competitors "only leave comments" or "can't block merges" when several of them *can* post GitHub check runs or optional approvals, and never state planned Limpid Gate features as already shipped.

---

## 1. Side-by-Side Comparison (as of 2026-12-14)

| Tool | What it does well today | Public pricing (2026-12-14) | Merge-blocking mechanism | Cross-family quorum (excludes author family)? | Revision + policy-bound ledger & anti-resurrection? |
|---|---|---|---|---|---|
| **CodeRabbit** | Automated PR summaries, line-by-line reviews, multi-repo context, built-in & custom natural-language **Pre-Merge Checks** (`off` / `warning` / `error`), optional auto-approval (re-checks that the PR head has not changed before approving). | Free (OSS / summaries); paid per active PR developer/month ([pricing](https://www.coderabbit.ai/pricing)). | Posts a GitHub Check Run (`CodeRabbit`) or commit status; teams can mark it required in branch protection / rulesets. Skipped or rate-limited reviews default to passing; errors fail the check when `fail_commit_status` is set. | **Not documented.** No documented requirement for two distinct non-author model families or author-family exclusion. | **Not documented.** Commit-scoped check runs and head re-check before auto-approval; no documented append-only `(PR, head SHA, base SHA, policy version)` ledger or attempt-fenced anti-resurrection. |
| **GitHub Copilot Code Review** | Native GitHub PR review with inline suggestions and severity ratings. Optional admin toggle (GA per GitHub's 2026-10-28 changelog) allows Copilot to submit formal **Approve** reviews (optionally path-scoped) that count toward merge requirements and auto-dismiss on new pushes. | Paid Copilot plans only (not included in Copilot Free): Pro ($10), Pro+ ($39), Max ($100), Business ($19), Enterprise ($39) per user/month ([plans](https://github.com/features/copilot/plans)). | **Comment-only by default** (does not satisfy required approvals unless org/repo admins explicitly enable Copilot approvals). | **Not documented.** No documented mechanism to exclude the coding agent's own model family or require a second independent family. | **Not documented.** Uses GitHub's native PR review dismissal on push (commit-only; not bound to base SHA, policy version, CI checks, deterministic scans, or monotonic attempt numbers). |
| **Graphite (Graphite Agent, formerly Diamond + Merge Queue)** | End-to-end stacked-PR workflow (`gt` CLI), codebase-aware AI review (**Graphite Agent** + Chat), and a **stack-aware merge queue** that rebases and tests stacks concurrently to keep `main` green. | Hobby (free); Starter / Team per user/month; Enterprise custom ([pricing](https://graphite.com/pricing)). | Integrates with GitHub status checks and required reviews to gate entry into the merge queue. | **Not documented.** No documented multi-family model separation from the PR's authoring agent. | **Not documented.** Focuses on merge-queue throughput and trunk freshness rather than an append-only cross-model evidence ledger. |
| **Qodo Merge (formerly PR-Agent)** | Open-source/hosted PR review, ticket fulfillment, and custom YAML **PR Compliance Checklists** (`pr_compliance_checklist.yaml`) that flag violations via PR comments and labels. | Trial / workspace credit packs + Enterprise custom ([pricing](https://www.qodo.ai/pricing/)). | Advisory comments/labels by default; teams enforce blocking by running Qodo in CI (e.g. GitHub Actions) and marking that job required in branch protection. | **Not documented.** No documented author-family exclusion or cross-family quorum gate. | **Not documented.** Per-run PR comments/labels/CI checks; no documented revision-locked audit ledger or attempt-fenced anti-resurrection. |
| **Greptile** | Full-codebase-indexed AI PR reviewer with configurable `strictness` (1–3), `commentTypes`, `.greptile/files.json` scoping, and a 0–5 **Confidence Score**. | Starter (free, 1 dev); Pro usage-based credits; Enterprise custom ([pricing](https://www.greptile.com/pricing)). | Optional GitHub status check (`"statusCheck": true` in `.greptile/config.json`, posting a "Greptile Review" check run) that can be marked required in branch protection; unresolved threads also block if conversation resolution is required. | **Not documented.** No documented cross-family quorum or author-family separation. | **Not documented.** Per-commit status check + PR comment; no documented unified ledger binding CI, deterministic secret/prompt-injection scans, base SHA, policy version, and human sign-off. |
| **Limpid Gate** *(see status columns)* | **Built / in review today:** Required GitHub check (`limpid/gate`), append-only PostgreSQL evidence ledger with RLS, webhook dedupe/jobs, deterministic secret & prompt-injection diff scanner, and model-family registry. **Target (T-008–T-011):** Combine customer CI, deterministic scan, two independent non-author Bedrock model families, and human sign-off in one gate. | Open-source (Apache-2.0); hackathon build runs on AWS Amplify Basic free tier + Bedrock usage (costs TBD in T-008/T-014). | **Built / in review:** Single required GitHub Check Run (`limpid/gate`, live merge refusal proven in T-004), backed by a PostgreSQL ledger with RLS (T-005), webhook dedupe/jobs (T-006), and row-locked gate evaluator with monotonic attempts (T-007, in review in #15). | **In progress / planned:** Model-family registry **built** (T-002); untrusted author-family commit hints **in review** (T-017, #14/#16); in-app reviewer core **in review** (T-008a, #20) with queue/budget/Bedrock wiring **planned** (T-008b/c); author-family quorum enforcement **planned** (T-009). | **Built / in review / planned:** Revision binding `(PR, head SHA, base SHA, policy version)`, append-only ledger, and late-attempt anti-resurrection **built / in review** (T-005–T-007); deterministic scanner **built** (T-001, wired in T-008); human sign-off UI/flow **planned** (T-011). |

---

## 1b. Closest alternatives (added 2026-12-29)

Section 1 is the 14 December snapshot. These tools are closer to Limpid Gate than the ones in it. Based on public documentation only; none was installed or tested.

| Tool | What overlaps with Limpid Gate | Source |
|---|---|---|
| **AWS gated review pipeline** (blog post, 17 November) | Recommends a reviewer from a different model family than the author. | [AWS DevOps blog](https://aws.amazon.com/blogs/devops/building-a-gated-review-pipeline-for-ai-coding-agents-on-aws) |
| **Warpway** | Ties each review to a commit and policy version, and won't auto-approve under an old policy. | [Auto-approval](https://warpway.ai/docs/auto-approval) |
| **Brunelly** | Several models, policy checked at the exact commit, hash-chained audit record. | [Review](https://brunelly.com/platform/review), [Governance](https://brunelly.com/governance) |
| **LoopOver** | Several models; can block. | [How reviews work](https://loopover.ai/docs/how-reviews-work) |
| **CodePanel** | A panel of models with a merge gate. | [Merge gate](https://codepanel.ai/docs/merge-gate) |

**What we did not find:** public documentation of a tool withdrawing an already green check after a rule change. That is an absence in the docs we read, not proof that no tool does it. Ours is not instant either: it needs a GitHub event, a sign-off page visit, or the hourly recovery job, which is still off.

---

## 2. Draft "First 30 Seconds" Positioning for the Article & Video

> **Guardrail (updated 2026-12-29):** Claim the combination, never a first. The code for all four parts is merged, but live model reviews and a full sign-off on preview are not yet proven.

> Reviewing AI-written code with several models is not new: AWS recommends it, and **LoopOver**, **Brunelly** and **CodePanel** do it. **CodeRabbit**, **Greptile** and **GitHub Copilot** can already take part in blocking a merge.
>
> The gap we work on is narrower: **a green check can outlive the rules behind it.** GitHub sends no event when a review policy changes, so an open PR can stay green under old rules.
>
> **Limpid Gate** combines four things: a pass tied to one exact `(PR, head SHA, base SHA, policy version)`, a ledger in which a late result from an older run can't replace a newer one, human sign-off on that exact revision, and no customer code run.

---

## 3. Claims to Avoid (Fact-Check Guardrails for T-014)

- **Do NOT say:** *"Other AI reviewers can't block merges."*
  - **Why:** CodeRabbit (`CodeRabbit` check run + Pre-Merge Checks), Greptile (`statusCheck: true`), Qodo (via GitHub Actions required check), and Copilot (when org admins opt in to Copilot approvals) can all participate in blocking merges.
- **Do NOT say:** *"Only Limpid Gate invalidates approvals on new pushes."*
  - **Why:** CodeRabbit re-checks that the PR head has not changed before auto-approving, and GitHub's native branch protection ("Dismiss stale pull request approvals when new commits are pushed") already dismisses PR reviews (including Copilot approvals) on new commits. Our difference is binding **all evidence** (CI + deterministic scan + 2 non-author model families + human sign-off) to **`(PR, head SHA, base SHA, policy version)`** with **monotonic attempt fencing** in an append-only ledger.
- **Do NOT say:** That live model reviews or human sign-off are proven in production.
  - **Why (2026-12-29):** The code is merged, but AWS refuses this account's Bedrock calls, the OpenRouter route has not run a live review, a full sign-off on preview is unproven, and there is no production deploy yet.
- **Do NOT say:** *"First"* or *"only"* about multi-model review, author-family separation, policy-bound reviews, or audit trails.
  - **Why:** See section 1b.
- **Do NOT say:** that a rule change turns an old green check red immediately.
  - **Why:** It takes a GitHub event, a sign-off page visit, or a recovery run.
- **Do say (accurately framed as planned):** Limpid Gate is designed to **complement** existing AI reviewers—the ledger schema already includes an `external_reviewer` evidence kind, with adapters for tools like CodeRabbit or Copilot planned on the post-hackathon roadmap.

---

## 4. Lineage & Credit (`god-of-code-kit` vs. Limpid Gate)

Limpid Gate's core verification ideas—binding evidence to an exact revision, refusing stale passes, and requiring independent non-author review—originated in our earlier open-source project, `god-of-code-kit`. Limpid Gate is a fresh, standalone GitHub App and web product built from scratch on AWS Amplify Gen 3, Next.js, and PostgreSQL with Row-Level Security, with reviewers on Amazon Bedrock and an opt-in OpenRouter route. What is new here is the GitHub-native required status check (`limpid/gate`), the append-only `(PR, head SHA, base SHA, policy version)` ledger with server-assigned attempt fencing, the deterministic diff scanner for secrets and prompt injection, and the zero-customer-code-execution architecture that reads customer CI rather than running untrusted code.

---

## 5. Dated Sources (Checked 2026-12-14)

1. **CodeRabbit** — Official documentation and configuration reference (check runs / commit status, Pre-Merge Checks, auto-approval settings):
   - https://docs.coderabbit.ai/ (HTTP 200, checked 2026-12-14)
   - https://docs.coderabbit.ai/reference/configuration (HTTP 200, checked 2026-12-14)
2. **GitHub Copilot Code Review** — Official GitHub documentation (comment-only default, optional admin-enabled Copilot approvals with push dismissal, GA 2026-10-28):
   - https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/code-review (HTTP 200, checked 2026-12-14)
3. **Graphite (Graphite Agent / formerly Diamond & Merge Queue)** — Official Graphite documentation (stacked PRs, Graphite Agent reviews, stack-aware merge queue):
   - https://graphite.com/docs/graphite-merge-queue (HTTP 200, checked 2026-12-14)
4. **Qodo Merge (formerly PR-Agent)** — Official Qodo documentation (PR compliance checklists, comments/labels, CI/CD status check integration):
   - https://docs.qodo.ai/code-review (HTTP 200, checked 2026-12-14)
   - https://docs.qodo.ai/code-review/pr-command-and-interaction-reference (HTTP 200, checked 2026-12-14)
5. **Greptile** — Official Greptile documentation (`strictness`, `statusCheck`, confidence scores, `.greptile/config.json`):
   - https://www.greptile.com/docs/introduction (HTTP 200, checked 2026-12-14)
