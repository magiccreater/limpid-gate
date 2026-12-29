# Limpid Gate — Hackathon Demo Video Script (< 3 Minutes)

> **Video description must start with:** `#AWSAmplifyCompetition`
> **Audio:** Voiceover only (no copyrighted music).
> **Target length:** ~2:20 (strictly under 3:00; spoken script below is under 400 words).
> **Before recording:** Complete the `TODO` items marked below once preview sign-off, Bedrock access, and production deploy are verified.

---

## Shot List

| Shot | Time | Screen / Visual | Status / Notes |
| --- | --- | --- | --- |
| 1 | 0:00–0:20 | Limpid Gate dashboard (`/`) showing recorded demo PRs | Ready on preview (`https://preview-mqfx--limpid-gate.amplify.app`) |
| 2 | 0:20–0:45 | Simple slide: same commit, policy v1 (green) → policy v2 (old pass no longer counts), then the four parts of one revision: PR, head, base, policy | Static slide (no third-party logos/trademarks) |
| 3 | 0:45–1:25 | Dashboard (`/`) inspecting `codex/v2` (#5) and `codex/v3` (#6), then stepping through **Replay a blocked merge** (v1 → v2 stale → v3) | Ready on preview (uses sanitized Dec 14 recording + local replay) |
| 4 | 1:25–1:55 | Click **Sign-off status** → `/pr/{owner}/{repo}/{number}`: GitHub sign-in, revision SHAs, reasons, and **Sign off on this revision** | `[TODO: record after full live sign-off verification on preview/production]` |
| 5 | 1:55–2:15 | Dashboard **Evidence log** and **Review costs** + `/install` page (`Install on your repo`, `.limpid.yml`, required check) | `/install` ready; cost figure based on Dec 14 & Dec 18 token estimates |
| 6 | 2:15–2:30 | Architecture diagram (Next.js on Amplify Gen 3, Managed PostgreSQL + RLS, GitHub App, in-app Bedrock review jobs) + repo URL | Ready |

---

## Spoken Script

### [0:00 – 0:20] Hook & Required Disclosure (Shot 1)

> Hi, I'm Chintan, and I built Limpid Gate for the AWS Amplify Your Ideas competition.
>
> Your coding agent opened 30 pull requests overnight. Who checked them, and did that check still apply after the last push?

### [0:20 – 0:45] A Green Check Can Outlive Its Rules (Shot 2)

> Other tools already review with several models, and GitHub can dismiss approvals on a new push. But when the rules change, GitHub sends no event, so a green check can outlive the rules behind it.
>
> Limpid Gate ties every pass to the exact head, base and policy version. Late results can't overwrite newer ones, and a person can sign off on that exact revision. It's advisory until a repository requires `limpid/gate`.

### [0:45 – 1:25] Dashboard & Replay: v1 → v2 → v3 (Shot 3)

> Anyone can explore the public dashboard with no sign-in. These are the December 14 recorded runs on our demo repo, authored by OpenAI Codex.
>
> On `codex/v2`, unit tests passed, yet the diff hid an AWS example key and a prompt-injection comment. The scanner and both non-author reviewers failed it.
>
> In two early smoke runs on GitHub, `limpid/gate` went pending in 3.9 and 4.8 seconds after a push, and GitHub refused the merge with HTTP 405.
>
> In the interactive replay, an approved v1 goes stale when a new commit or base update arrives—fresh checks alone cannot restore approval until v3 is re-verified and signed again.

### [1:25 – 1:55] Live Human Sign-Off Screen (Shot 4)

> Clicking **Sign-off status** opens the sign-off screen.
>
> After signing in with GitHub, Limpid Gate checks live repository write access, shows the exact head and base SHAs, and lets you sign off only when all other required checks pass—refusing stale clicks if the PR changed underneath you.

### [1:55 – 2:15] Audit Trail, Cost & Install (Shot 5)

> Every attempt stays in the evidence log. Because we never run customer code, Amplify's free tier hosts the app and PostgreSQL ledger, and two Bedrock reviews on small diffs cost about a third of a cent per pull request, with a daily budget cap.
>
> On the Install page, setup is three steps: install the App, commit `.limpid.yml` to your base branch, and require `limpid/gate`.

### [2:15 – 2:30] Architecture & Close (Shot 6)

> Under the hood: Next.js on AWS Amplify Gen 3, Managed PostgreSQL with Row-Level Security, GitHub auth, and in-app Bedrock review jobs. It's open source under Apache-2.0. Thanks for watching!
