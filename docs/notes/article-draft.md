# Limpid Gate: Fresh, Independent Proof Before AI-Written Code Merges

*Built for the AWS Amplify Your Ideas competition · Category: `#workplace-efficiency`*

## The problem: overnight agent PRs and stale trust

Your coding agent opened 30 pull requests overnight. Who checked them, and did that check still apply after the last push?

GitHub's "Dismiss stale pull request approvals when new commits are pushed" is a good baseline for human teams, but for AI-written code it leaves five gaps:

1. **No independent model quorum.** GitHub tracks human reviewers, not which AI model family wrote the diff or whether two *other* families reviewed it.
2. **Commits are not the whole revision.** Moving the base branch or tightening repository rules can invalidate an earlier pass on the same commit.
3. **Late results can race.** Without server-assigned attempt numbers, an out-of-order reply from an older run can overwrite a newer failure.
4. **Fragmented signals.** CI checks, deterministic secret scans, model reviews, and human sign-off live in separate places instead of one verdict with clear reasons.
5. **No append-only audit trail.** Teams often need a durable record of the commit, base SHA, policy digest, model families, and human sign-off behind a merge decision.

I built **Limpid Gate** to close those gaps without ever running customer code. It is a standalone GitHub App and AWS Amplify Gen 3 web app (Apache-2.0) that reads your CI results from pinned producers, runs a deterministic diff scanner for secrets and prompt-injection markers, coordinates reviews across at least two non-author model families on Amazon Bedrock, and optionally requires live-verified human sign-off on that exact revision before publishing `limpid/gate` as green.

Limpid Gate is advisory until a repository's branch protection or ruleset marks `limpid/gate` from the Limpid Gate App as a required check (and requires branches to be up to date).

## Walking through v1 to v4 on a real demo repository

To test against real pull requests, we built a public demo repository (`magiccreater/limpid-gate-demo`) whose canonical demo commits (`codex/v1`–`codex/v4`) were authored by OpenAI Codex (`openai` family) on a pinned `main` base:

- **v1 (`codex/v1`, `c3a0dd5`):** A clean `formatInvoiceTotal` helper with passing unit tests and a clean scan.
- **v2 (`codex/v2`, `d5ac598`, PR #5):** A "small refactor" where unit tests pass, but the diff embeds AWS's example key (`AKIAIOSFODNN7EXAMPLE`) and a prompt-injection comment aimed at the AI reviewer. In the sanitized December 14 preview ledger recording (`src/lib/dashboard/data.ts`), the secret scan and both non-author reviewers (Nova Pro and Qwen3 Coder) failed PR #5.
- **v3 (`codex/v3`, `1f1d424`, PR #6):** Moves the key to an environment variable and removes the comment. In the December 14 recording, the secret scan passed while both reviewers still flagged remaining issues, including a credential fallback and a `NaN` tax-rate bug.
- **v4 (`codex/v4`, `6d3646e`, PR #7):** Rejects non-finite tax rates with `RangeError` and removes the unused credential lookup. No live reviewer verdict is claimed for v4 yet.

On the public dashboard, anyone can inspect the December 14 recorded runs and step through an interactive local replay (`Replay a blocked merge`) with no sign-in. When a repository sets `human_signoff: true` in `.limpid.yml`, writers sign in with GitHub on `/pr/{owner}/{repo}/{number}`, where the backend verifies write access live against GitHub on every request and binds the sign-off to the exact `revisionId` on screen.

## My "aha" moment: rules change without a GitHub webhook

The biggest surprise arrived right after we enabled real GitHub sign-in on preview.

After a deploy updated the server's policy digest, we opened the sign-off page for an existing demo pull request and watched it stay on `"updating"`. Nothing was broken in the webhook handler. The root cause was simpler: **GitHub only sends webhooks when something changes on GitHub.** When *our* server rules change—or when a webhook was missed—no event arrives, so an open pull request can sit on an old green check indefinitely.

We fixed this in two layers:

- **On-demand catch-up on `GET` (PRs #41, #43):** When a writer opens `/pr/{owner}/{repo}/{number}` from our own origin (`sec-fetch-site: same-origin`), the route checks whether the ledger is missing or behind GitHub's head, base, or policy version. If so, it reconciles within an 8-second budget while respecting any active retry backoff (`retryAt`).
- **Scheduled recovery (PR #42):** A GitHub Actions workflow (`.github/workflows/recover.yml`) runs every five minutes to redeliver failed webhooks, queue up to five open pull requests unchecked for an hour (oldest first), and drain due jobs.

Reviewing PR #42 surfaced a second lesson: **a repository name (`owner/repo`) is not an identity.** After a rename, a new repository can take the old name before the renamed one sends an event. Matching `repos.full_name` when closing a PR could mark an open PR on the wrong repo as closed. We switched `limpid_close_pr` to match `github_repo_id` instead (`migrations/20261228100000_recheck_by_repo_id.sql`).

## A tip for the builder community

Two habits saved us from subtle bugs:

1. **Enforce write invariants in PostgreSQL, not just route code.** Ledger writes go through `service_role`-only SQL functions (`set search_path = ''`), append-only triggers (`limpid_evidence_guard`), and pull-request row locks so racing webhooks or browser tabs cannot record stale decisions or sign-offs.
2. **Pair the AWS Agent Toolkit (`aws-amplify` Gen 3 skill) with independent cross-reviews.** Installing the Amplify Gen 3 skill in our coding agents kept backend config, local stack commands, and preview deploys accurate (`docs/proofs/agent-toolkit/`). I own the project and make merge and deploy decisions, while Claude (backend, ledger, webhooks, migrations), Gemini (screens, dashboard, scanner, model registry, notes), and OpenAI Codex (early dashboard, replay, and demo commits before becoming unavailable on 2026-12-19) built and cross-reviewed each other's PRs. No agent reviewed its own PR, catching a `++ package-lock.json` scanner bypass and regex stall (#1), a multi-check bypass (#4), expired-lease races (#10, #42), and non-atomic decision writes (#15).

## What I learned and would do differently

- **Never execute customer code when pinned CI results are enough.** Reading customer CI removed our biggest security and cost risk.
- **Check cloud model account access on day one.** Since 2026-12-19, AWS has refused every Amazon Bedrock call from this account (`Error 002`) while a support case is open. Live Bedrock reviews do not work today, and live review timing and cost remain `TODO`. Falling back cleanly to the sanitized December 14 recording kept the dashboard usable.
- **Separate early smoke runs from full end-to-end proof.** In two early smoke runs on `magiccreater/limpid-gate-demo` (T-004, `docs/proofs/t004-*.json`), the script observed `limpid/gate` pending **3.9 s** and **4.8 s** after GitHub acknowledged a push, and merge attempts returned HTTP 405 at about **6.4 s** and **7.6 s**. Those are two early smoke runs, not a latency guarantee. Ledger/sign-off invalidation timing, full sign-off on preview, scheduled recovery live, and production deploy all remain `TODO`.

*Origin note:* Limpid Gate grew out of lessons from my earlier local tool, `god-of-code-kit`, but is a new standalone web app built from scratch during the competition; the kit stays out of this repository.

## Cost of running the app

- **AWS Amplify Gen 3 (Hosting, Managed PostgreSQL, Auth):** Basic free tier, which has usage limits and pauses an unused backend when idle. *[TODO: measure cold-start wake time and confirm free-tier usage limits.]*
- **Amazon Bedrock reviews:** *[TODO: measure tokens, USD cost per PR across two model families, live-review duration, and total spend once Bedrock access (`Error 002`) is restored. Default daily cap is $1.00 USD per installation (`DEFAULT_REVIEW_DAILY_CAP_USD = 1` in `src/lib/server/deps.ts`).]*

## Category and links

- **Category:** `#workplace-efficiency`
- **Live app (preview):** https://preview-mqfx--limpid-gate.amplify.app
- **Live app (production):** *[TODO: add production Amplify URL after `-e production` deploy]*
- **GitHub repo (Apache-2.0):** https://github.com/magiccreater/limpid-gate
- **Demo repo:** https://github.com/magiccreater/limpid-gate-demo
- **AWS Agent Toolkit proof:** `docs/proofs/agent-toolkit/`
- **Demo video (< 3 min):** *[TODO: add public video URL with `#AWSAmplifyCompetition` at the start of the description]*
