# Limpid Gate — Builder Center Article Notes

> Living notes for the **AWS Amplify Your Ideas** submission article (500+ words required, submit by **Jan 13, 2027**).
> Rule: never include AWS account IDs, secrets, or personal credentials in this file.
> Full article draft: [`docs/notes/article-draft.md`](article-draft.md) · Video script: [`docs/notes/video-script.md`](video-script.md)

## (a) Overview and Problem

**One-line pitch:** *"Your coding agent opened 30 PRs overnight. Who checked them, and did that check still apply after the last push?"*

**What Limpid Gate is:** A GitHub App and Amplify Gen 3 web application that is advisory until a repository requires the `limpid/gate` check, and then blocks AI-written pull requests until there is **fresh, independent proof** for the exact code being merged:
1. The customer's own CI results from pinned producers (we never execute customer code),
2. A deterministic secret & risky-pattern scan,
3. Reviews from **at least two distinct AI model families** on Amazon Bedrock, excluding the model family that authored the code, and
4. Optional human sign-off on the verified revision before the gate turns green.

**Current build status (as of 2026-12-29):**
- **Built & merged on `main`:**
  - Deterministic diff scanner for secrets and prompt injection (T-001, #1) and canonical Bedrock model-family registry (T-002, #2).
  - Live GitHub merge-refusal smoke runs on `magiccreater/limpid-gate-demo` (T-004, #6).
  - Append-only PostgreSQL evidence ledger with Row-Level Security and immutability triggers (T-005, #9), webhook deduplication and leased reconcile jobs with an 8 s webhook budget (T-006, #10), and ledger-backed gate evaluator with monotonic attempts and write fencing (T-007, #15).
  - In-app review jobs, hard daily budget cap (`DEFAULT_REVIEW_DAILY_CAP_USD = 1`), Bedrock Converse adapter, and retry-soon budget deferral (T-008, T-020, T-021, T-025, #20–#23, #29).
  - Trusted author catalog and two-non-author-family quorum (T-009, #24), untrusted commit hint detector (T-017, #14/#16), and canonical demo commits `codex/v1`–`codex/v4` (T-010, T-019, T-024, #18, #28).
  - Read-only dashboard with December 14 recorded preview data, live demo ledger view (#5, #6, #7), and interactive per-visitor replay (T-011, T-012, #25, #26, #28).
  - `.limpid.yml` policy loading from the base branch tip (T-013a, #32–#33), human sign-off backend with live GitHub write-access checks (T-013b, #34–#36), sign-off & install screens with GitHub sign-in (#37–#40), `GET` catch-up with `retryAt` backoff preservation (#41, #43), load-race abort guard (#44), and scheduled webhook redelivery + open-PR re-checks (T-023, #31, #42).
- **Blocked (do not claim live reviews work today):**
  - Live Bedrock re-runs of demos #5–#7 (T-022): AWS has refused every Bedrock call from this account (`Error 002`) since 2026-12-19; support case open. The dashboard's recorded demo results are from December 14.
- **Not yet verified live:**
  - Full human sign-off flow on preview, scheduled hourly recovery workflow (`recover.yml`, not turned on yet), production deploy (`-e production`), and friend/beta install time.

**Why GitHub's built-in "Dismiss stale pull request approvals" isn't enough:**
1. GitHub counts approvals per commit (including Copilot approvals where an admin enables them)—it cannot enforce a quorum of distinct model families or exclude the author's model family.
2. Evidence in Limpid Gate is bound to `(pr_id, head_sha, base_sha, policy_version)`—retargeting the base branch or tightening `.limpid.yml` invalidates older passes even on the same commit.
3. Server-assigned monotonic `attempt_num` rules and versioned decision snapshots prevent late or out-of-order results from older attempts from ever turning the gate green.
4. CI checks, deterministic scans, Bedrock reviewers, and optional human sign-off combine into one transactional decision with readable reasons.
5. Every merge decision writes to an append-only evidence ledger (commit SHA, base SHA, policy hash, model families, and human sign-off) that teams can inspect when compiling change-management records.

### Originality and Lineage

Limpid Gate is a new, standalone GitHub App and AWS Amplify Gen 3 web application built from scratch during the submission period in its own public Apache-2.0 repository (`magiccreater/limpid-gate`). Prior art: **CodeRabbit already offers configurable pre-merge checks**, **Copilot offers optional push-dismissed approvals**, and my earlier public repository (`god-of-code-kit`) **documents revision-bound verification**. What is new in Limpid Gate is the **combination**: revision-bound CI evidence from pinned trusted producers, a cross-model review quorum that excludes the author's model family, live-checked human sign-off on the exact revision, and an append-only audit ledger—packaged as a standalone, zero-code-execution GitHub App on Amplify Gen 3 and PostgreSQL. See `docs/notes/competitors.md` for the dated competitor check.

- [ ] TODO: Add final link to the live Amplify Gen 3 production URL.

## (b) The "Aha" Moment

- **Rules change without a GitHub webhook (#41, #42, #43):** After enabling real GitHub sign-in on preview, demo PR #5 stayed on `"updating"` because a deploy changed the server's policy digest and GitHub never sends a webhook when *our* rules change. Fixing this led to safe same-origin `GET` catch-up (with `retryAt` backoff preservation) plus a scheduled hourly open-PR re-check.
- **Repository names are not identities (#42):** During review of the scheduled re-check, we caught that `repos.full_name` is not unique after a rename (a new repo can reuse the old name before the renamed one sends an event), so closing a PR had to match `github_repo_id` instead of `full_name` (`migrations/20261228100000_recheck_by_repo_id.sql`).
- **Architectural pivot:** Reading customer CI results from pinned producers instead of building a cloud code-execution runner removed the biggest security and cost risk.

## (c) A Community Tip or Resource That Helped

- **AWS Agent Toolkit (`aws-amplify` Gen 3 skill):** Using the Amplify Gen 3 skill directly inside our coding agents kept backend config, local stack commands, and preview deploys accurate (`docs/proofs/agent-toolkit/`).
- **Managed PostgreSQL + Row-Level Security (T-005–T-007, T-013b, T-023):** Putting append-only immutability triggers (`limpid_evidence_guard`), `service_role`-only RPC helpers with `set search_path = ''`, and PR row locks directly in PostgreSQL kept the write boundary enforceable even when webhooks or browser tabs race.
- **Independent cross-model PR reviews:** Chintan owns the project and makes merge/deploy decisions; Claude (backend/infra), Gemini (screens/scanner/registry/notes), and OpenAI Codex (early dashboard/replay/demo commits before becoming unavailable on 2026-12-19) built and cross-reviewed each other's PRs (no agent reviews its own work), catching real bugs before merge:
  - Claude caught a diff-parser bypass in Gemini's PR #1 (`++ package-lock.json`) plus a quadratic regex stall on 360 KB lines, and human-name/email false positives in PR #16.
  - Gemini caught a multi-check gate bypass in Claude's PR #4, a stalled-worker ledger-write / head-rewind race in PR #15, a stale `409` view in PR #34, and the missing lease guard and `full_name` ambiguity in PR #42.
  - Codex caught producer-collapsing CI checks, stale base/policy reuse, and non-atomic decision writes in PR #15, plus stalled-worker lease expiry in PR #10.

## (d) Lessons Learned and What We'd Do Differently

- **Ship the live Amplify URL early** and keep pure logic (scanner, model registry) isolated and unit-tested.
- **Check cloud model account access on day one:** AWS has refused every Bedrock call from this account (`Error 002`) since 2026-12-19 while a support case is open, blocking live Bedrock verification (T-022).
- **Early live enforcement timing (T-004):** In two early smoke runs on `magiccreater/limpid-gate-demo`, the script first observed `limpid/gate` pending **3.9 s** and **4.8 s** after GitHub acknowledged the push, and the subsequent merge attempts returned HTTP 405 at about **6.4 s** and **7.6 s** after the push (`docs/proofs/t004-*.json`). Two early smoke observations only, not a latency guarantee. T-004 did not measure ledger or sign-off invalidation.
  - [ ] TODO: Measure ledger and sign-off invalidation separately once verified live.
  - [ ] TODO: Record friend/beta repo install time and production cold-start check.

## (e) Cost of Running the App

- **AWS Amplify Gen 3 Hosting & Managed PostgreSQL / Auth:** Basic free tier ([pricing](https://aws.amazon.com/amplify/pricing/), read 2026-12-29): 100 BCU-hours/month per backend (then paused until the next month), asleep after 5 minutes without traffic, woken by the next request, minimum 0.5 BCU while awake. Usage read on 2026-12-29: **1.49 BCU-hours** this month. Staying awake all month is ~365 BCU-hours, so `recover.yml` was changed to hourly (PR #45).
  - Single preview wake-up sample after >=9 idle minutes (`/`): request 1 HTTP 200 (`1.327 s` first byte, `2.972 s` total); request 2 (`0.223 s` / `0.258 s`); request 3 (`0.312 s` / `0.346 s`).
  - 2026-12-31, preview: a first visit took about 7 s and showed the recorded demo, because the page gave up on the ledger too early. After raising the wait to 20 s (PR #60), a first visit after 7 idle minutes took `4.262 s` in total and showed the live ledger; the next took `0.215 s`. Usage read that day: **2.81 BCU-hours** in December.
- **Free hosted reviewers, live on 2026-12-31:** both reviews of demo #7 finished in **14.4 s** in total (one run), at no cost. A human sign-off on demo #11 turned `limpid/gate` green about 2 s after it was saved (one run).
- **Amazon Bedrock (2 distinct model families per PR review, default daily cap `$1.00` USD/installation in `src/lib/server/deps.ts`):**
  - Token-estimated cost on very small diffs (not from an AWS bill): **about `$0.0035` per PR** for two reviewers — December 14 preview recording (`src/lib/dashboard/data.ts`): `$0.003547` for PR #5 and `$0.003388` for PR #6 (two reviews each); December 18 local run (`.ai/specs/T-022/spec.md`): `$0.006823` for four calls.
  - [ ] TODO: Measure live-review duration and confirm billed spend once account-level Bedrock access (`Error 002`) is restored.

## (f) Category

- `#workplace-efficiency`

## (g) Links

- **Live App (Preview):** https://preview-mqfx--limpid-gate.amplify.app
- **Live App (Production):** TODO (add after `-e production` deploy)
- **GitHub Repository (Apache-2.0):** https://github.com/magiccreater/limpid-gate
- **Demo Repository:** https://github.com/magiccreater/limpid-gate-demo (canonical OpenAI Codex authorship record in `docs/proofs/demo-authorship.md`, PR #18)
- **Article Draft:** `docs/notes/article-draft.md`
- **Video Script:** `docs/notes/video-script.md`
- **Competitor Analysis:** `docs/notes/competitors.md`
- **Demo Video (< 3 min):** TODO (add public URL with `#AWSAmplifyCompetition` at start of description)
- **AWS Agent Toolkit Proof:** `docs/proofs/agent-toolkit/`
