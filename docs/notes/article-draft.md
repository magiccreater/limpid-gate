# Limpid Gate: A Green Check Shouldn't Outlive the Rules Behind It

*Built for the AWS Amplify Your Ideas competition · Category: `#workplace-efficiency`*

## My "aha" moment: a green check can outlive the rules behind it

Your coding agent opened 30 pull requests overnight. This morning they are green. But green under which rules?

I built **Limpid Gate**, a GitHub App that posts one required check, `limpid/gate`, and turns it green only when tests, scans, AI reviews and, if you want it, a person have all approved the change.

While testing it, I deployed a change to its review rules and opened the page where a person signs off on a pull request. It sat on "updating". The webhook handler was fine. **GitHub sends webhooks when something changes on GitHub.** When *our* rules change, or a webhook is missed, no event arrives, so an open PR can keep a green check earned under rules that no longer exist.

So in Limpid Gate a pass belongs to one exact revision: the PR, its head commit, its base commit and the policy version. Change any of them and the old pass no longer counts.

We close the "no event" hole in two layers:

- **On-demand catch-up (PRs #41, #43):** When a writer opens the sign-off page from our own origin, the server compares its records with GitHub's head, base, and the current policy version, and tries to catch up within 8 seconds.
- **Scheduled recovery (PRs #42, #45):** A GitHub Actions workflow (`.github/workflows/recover.yml`, not turned on yet) runs hourly to redeliver failed webhooks, queue up to five open PRs unchecked for 50 minutes (oldest first), and drain due jobs.

So the withdrawal is not instant. After a rule change, the green check on GitHub stays until the next GitHub event, a sign-off page visit, or, once it is on, a recovery run.

Reviewing PR #42 surfaced a second lesson: **a repository name (`owner/repo`) is not an identity.** After a rename, a new repo can take the old name, so matching by name could close the wrong repo's PR. We switched to GitHub's numeric repository ID.

## The problem: stale proof, scattered signals

Using several models to review AI-written code is not new, and I don't claim it. [AWS recommends a reviewer from a different model family](https://aws.amazon.com/blogs/devops/building-a-gated-review-pipeline-for-ai-coding-agents-on-aws), and [LoopOver](https://loopover.ai/docs/how-reviews-work), [Brunelly](https://brunelly.com/platform/review) and [CodePanel](https://codepanel.ai/docs/merge-gate) run several models and can block a merge. [CodeRabbit's check](https://docs.coderabbit.ai/pr-reviews/status-check) can be made required, and GitHub can dismiss approvals when new commits are pushed. [Warpway](https://warpway.ai/docs/auto-approval) ties each review to a commit and a policy version.

Four gaps still bothered me:

1. **Rules change without an event.** A stricter policy or a missed webhook should make an earlier pass stop counting, even though the commit is the same.
2. **Late results can race.** Without server-assigned attempt numbers, an out-of-order reply from an older run can overwrite a newer failure.
3. **Signals are scattered.** CI checks, secret scans, model reviews, and human sign-off often live in separate places instead of one verdict with clear reasons.
4. **The record is easy to lose.** Teams need a durable record of the commit, base SHA, policy digest, model families, and human sign-off behind a merge decision.

Limpid Gate's answer is the combination: proof tied to head, base and policy; a PostgreSQL ledger that rejects late results; human sign-off on that exact revision; and no customer code run. It runs as an AWS Amplify Gen 3 web app (Apache-2.0) that reads pinned CI checks, runs a deterministic diff scanner for secrets and prompt-injection markers, coordinates reviews across at least two non-author model families (Amazon Bedrock by default), and optionally requires live-verified human sign-off before turning `limpid/gate` green.

Limpid Gate is advisory until branch protection or a ruleset makes `limpid/gate` required and requires branches to be up to date.

## Walking through v1 to v4 on a real demo repo

We built a public demo repo (`magiccreater/limpid-gate-demo`) with canonical commits (`codex/v1`–`codex/v4`) authored by OpenAI Codex (`openai` family) on a pinned `main` base:

- **v1 (`c3a0dd5`):** A clean `formatInvoiceTotal` helper with passing tests and a clean scan.
- **v2 (`d5ac598`, PR #5):** Tests pass, but the diff embeds AWS's example key (`AKIAIOSFODNN7EXAMPLE`) and a prompt-injection comment aimed at the reviewer. In the December 14 preview recording, the secret scan and both non-author reviewers (Nova Pro and Qwen3 Coder) failed PR #5.
- **v3 (`1f1d424`, PR #6):** Moves the key to an environment variable and removes the comment. In the December 14 recording, the scan passed, but Nova Pro flagged a possible credential fallback (the code defaults to an empty string) and Qwen3 Coder reported key exposure and an uncited reviewer directive absent from v3. In a December 18 local run, Nova Pro passed v3 while Qwen3 Coder cited the environment lookup and tax validation, and our test confirmed `formatInvoiceTotal` returns `USD NaN` for `NaN`. Reviewers can be wrong, so a dissent blocks and a person looks.
- **v4 (`6d3646e`, PR #7):** Rejects non-finite tax rates with `RangeError` and drops the unused credential lookup. No live reviewer verdict is claimed for v4 yet.

Anyone can inspect the December 14 recordings and step through a local replay (`Replay a blocked merge`) on the dashboard with no sign-in. With `human_signoff: true` in `.limpid.yml`, writers sign in with GitHub on `/pr/{owner}/{repo}/{number}`, where the backend verifies write access live and binds the sign-off to the exact revision shown.

## A tip for the builder community

1. **Enforce write invariants in PostgreSQL.** Ledger writes go through `service_role`-only SQL functions, append-only triggers, and PR row locks so racing webhooks or tabs cannot record stale decisions or sign-offs.
2. **Pair the AWS Agent Toolkit (`aws-amplify` Gen 3 skill) with independent cross-reviews.** The skill kept backend config, local commands, and preview deploys accurate (`docs/proofs/agent-toolkit/`). I own the project and approve merges and deploys; Claude (backend, ledger, webhooks, migrations), Gemini (screens, dashboard, scanner, model registry, notes), and OpenAI Codex (early dashboard, replay, demo commits until 2026-12-19) built and cross-reviewed each other's PRs. No agent reviewed its own PR, catching a lockfile scanner bypass and regex stall (#1), a multi-check bypass (#4), expired-lease races (#10, #42), and non-atomic writes (#15).

## Known limits

- **False blocks are real.** One failing reviewer blocks the merge. Nova Pro failed v3 on December 14 and passed it on December 18. I chose a wrongly blocked PR over a wrongly merged one, but it costs someone's time.
- **One declared author per repository.** The author's model family comes from our server's list or from `.limpid.yml` on the base branch, never from a commit line, which anyone can fake. The cost is that a repo whose PRs come from several AI tools can name only one.
- **Different families are a precaution, not a guarantee.** [One small study](https://stephens.page/blog/fresh-eyes-beat-a-second-family/paper) concluded that most of the gain comes from an independent second look, which a fresh session of the same model also gives. I have not measured which catches more here.
- **Withdrawal is not instant,** as described above, and hourly recovery is not on yet.

## What I learned and would do differently

- **Never run customer code when pinned CI results are enough.** Reading CI removed our biggest security and cost risk.
- **Do not ping a free-tier backend around the clock.** We first scheduled recovery every five minutes, then realized Amplify Basic gives 100 BCU-hours/month per backend and pauses it until the next month when exhausted—staying awake all month at 0.5 BCU is about 365 BCU-hours. Making recovery hourly (PR #45) should keep it inside the free plan.
- **Check cloud model access on day one.** Since 2026-12-19, AWS has refused every Bedrock call from this account while a support case is open, so live Bedrock reviews do not work today and live-review duration stays `TODO`. I added an opt-in route through OpenRouter (PR #48) as a fallback; it has not run a live review yet.
- **Separate early smoke runs from full proof.** In two early runs on `magiccreater/limpid-gate-demo`, `limpid/gate` went pending **3.9 s** and **4.8 s** after a push, and merge attempts returned HTTP 405 at about **6.4 s** and **7.6 s**—two early runs, not a latency guarantee. Ledger/sign-off invalidation timing, full sign-off on preview, scheduled recovery live, and production deploy remain `TODO`.

*Origin note:* Limpid Gate grew out of lessons from my earlier local tool, `god-of-code-kit`, but is a new web app built during the competition; the kit stays out of this repo.

## Cost of running the app

- **AWS Amplify Gen 3 (Hosting, Managed PostgreSQL, Auth):** Basic free tier ([pricing](https://aws.amazon.com/amplify/pricing/), read 2026-12-29): 100 BCU-hours/month per backend, asleep after 5 minutes idle, woken by the next request, minimum 0.5 BCU awake. Usage on December 29: **1.49 BCU-hours** this month. Single preview sample after at least 9 idle minutes: first home request HTTP 200 in 2.97 s (1.33 s first byte), then 0.26 s (0.22 s) and 0.35 s (0.31 s) warm.
- **Amazon Bedrock reviews:** About **$0.0035 per PR** for two reviewers, estimated from tokens at configured prices on very small diffs, not from a bill (December 14: $0.003547 for PR #5, $0.003388 for PR #6; December 18 local run: $0.006823 for four calls). Default daily cap: $1.00/installation. *[TODO: measure live-review duration once Bedrock access is restored.]*

## Category and links

- **Category:** `#workplace-efficiency`
- **Live app (preview):** https://preview-mqfx--limpid-gate.amplify.app
- **Live app (production):** *[TODO: add production URL after `-e production` deploy]*
- **GitHub repo (Apache-2.0):** https://github.com/magiccreater/limpid-gate
- **Demo repo:** https://github.com/magiccreater/limpid-gate-demo
- **AWS Agent Toolkit proof:** https://github.com/magiccreater/limpid-gate/tree/main/docs/proofs/agent-toolkit
- **Demo video (< 3 min):** *[TODO: add public video URL with `#AWSAmplifyCompetition` at the start of the description]*
