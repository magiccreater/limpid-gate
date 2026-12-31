# Limpid Gate

**Fresh, independent proof before AI-written code merges.**

Your coding agent opened 30 pull requests overnight. Who checked them, and did that check still apply after the last push?

Limpid Gate is a GitHub App that blocks AI-written pull requests until there is proof for the *exact* code being merged:

- your CI results for that commit, from producers you pin,
- a deterministic security scan,
- reviews from **two different model families** on Amazon Bedrock, neither of them the family that wrote the code.

Any new push or policy change makes the old proof **stale**. The ledger retains earlier attempts so you can inspect what changed.

> Built for the AWS **Amplify Your Ideas** competition · category `#workplace-efficiency`
> Live preview: https://preview-mqfx--limpid-gate.amplify.app

## What works today

| Piece | Status |
|---|---|
| GitHub App webhook with HMAC signature check (fails closed) | Working |
| `limpid/gate` check run decided from trusted CI checks, pinned by producer app id and head commit | Working |
| GitHub refuses the merge while `limpid/gate` is pending | Proven on [limpid-gate-demo](https://github.com/magiccreater/limpid-gate-demo): merge refused with HTTP 405, gate pending 3.9 s and 4.8 s after a push ([records](docs/proofs/)) |
| Deterministic diff scanner (secrets, prompt-injection markers, risky patterns) | Working, unit-tested |
| Weak-crypto scan: MD5, SHA-1 and hard-coded keys block the merge; RSA, elliptic-curve and Diffie-Hellman warn, or block if the repo asks, with a replacement for each (T-027) | Working, unit-tested |
| Bedrock model-family registry (cross-region prefixes count as one family) | Working, unit-tested |
| Postgres ledger, webhook deduplication and reviewer quorum | Implemented on this branch, deployment pending |
| Read-only dashboard | Recorded demo PRs (#5, #6) plus a demo-only ledger view (#5, #6, #7 `codex/v4`) |
| Authenticated human sign-off | Planned in T-013 |

## Explore the dashboard

Run `npm ci` and `npm run dev`, then open [localhost:3000](http://localhost:3000). Without a backend, the dashboard uses a sanitized recording of the December 14 preview. No AWS or GitHub access is needed for the recording.

Choose **Replay a blocked merge**. The opening shows the recorded failure on PR #5. Everything after **Simulate a fix** is illustrative. Confirm the revision, simulate sign-off, select a new commit or a base update, then choose **Watch it go stale**. Fresh checks alone cannot restore approval. Confirm the new revision to finish. Reset, exit or reload to discard the local simulation. No replay step invokes a model, writes GitHub checks or signs a real PR.

To verify replay isolation, run a production build on localhost port 3181 (`npm run build && PORT=3181 npm start`). With Chromium available at `CHROMIUM_PATH` (`playwright-core` is installed as a devDependency), run `node scripts/check-replay.mjs`. The script blocks requests after page load and checks two browser contexts, double-click and keyboard navigation, both change types, and narrow screens.

To inspect the demo pull requests in [limpid-gate-demo](https://github.com/magiccreater/limpid-gate-demo), follow these steps.

1. Open **codex/v2** ([#5](https://github.com/magiccreater/limpid-gate-demo/pull/5)). CI passed, but the secret scan and both model reviewers flagged the embedded AWS example key and prompt-injection comment.
2. Switch to **codex/v3** ([#6](https://github.com/magiccreater/limpid-gate-demo/pull/6)). The secret scan passed, while in the December 14 recording Nova Pro flagged a possible credential fallback (even though the code defaults to an empty string) and Qwen3 Coder reported key exposure and a reviewer directive with no cited line. Compare the reports and blocker counts. A failed review can have zero blocking findings.
3. Inspect **codex/v4** ([#7](https://github.com/magiccreater/limpid-gate-demo/pull/7), commit `6d3646e`). This clean fix rejects non-finite tax rates with `RangeError` and removes the unused credential lookup. It appears in the dashboard when `AMPLIFY_BACKEND_URL` is connected to the live ledger (the offline December 14 recording keeps only #5 and #6 so no synthetic v4 verdicts are invented).
4. Open **Evidence log** for the timeline, or **Review costs** for reported model charges. Each PR is independent. The offline recording has no sign-off data.

With `AMPLIFY_BACKEND_URL` configured, the server reads only the three published demo PRs (#5, #6, #7) with their recorded base and head commits, showing up to twelve recent revisions per PR and caching successful ledger snapshots for 20 seconds so page views do not query the database on every request. Earlier policy revisions and replaced attempts are stale. The view is read-only. It never triggers a reviewer or changes GitHub. An unavailable backend falls back to the labeled recording. An empty ledger offers the recording separately.

## How it works

```mermaid
flowchart LR
    Push["Agent pushes to a PR"] --> GH["GitHub"]
    GH -->|"pull_request, check_run webhooks"| Hook["Next.js route on Amplify<br/>verify HMAC"]
    Hook --> Gate["Reconcile: read the PR head and<br/>every check run on it now"]
    Gate -->|"limpid/gate: pending / pass / fail"| GH
    Gate --> Ledger[("Postgres evidence ledger")]
    Gate --> Bedrock["Bedrock reviewers<br/>two non-author families"]
```

The gate never trusts the webhook payload. Every event triggers the same reconcile step: read the PR's current head, read every check run on that commit, decide, and publish only if our newest `limpid/gate` run disagrees. Duplicate or out-of-order deliveries therefore can't leave an old green verdict in place. Forks and commits with too many check runs to read fail closed (pending).

## Run it yourself

### 1. Prerequisites

- Node.js 22 and npm
- A GitHub account where you can register a GitHub App
- For deploys: an AWS account with AWS Amplify (free tier)

### 2. Install and check

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

CI runs the same commands on every pull request (`.github/workflows/ci.yml`).

### 3. Get an HTTPS webhook URL

GitHub needs a public HTTPS address that ends in `/api/github/webhook`.

- **Deployed:** your Amplify app's URL, e.g. `https://<your-app>.amplify.app/api/github/webhook`.
- **Local:** start the app with `npm run dev`, then open an HTTPS tunnel to port 3000 in a second terminal, for example `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`. Your webhook URL is `https://<tunnel-host>/api/github/webhook`.

### 4. Register a GitHub App

Put the URL from step 3 in `WEBHOOK_URL` (replace the example host with yours), then run the script:

```bash
WEBHOOK_URL="https://example.trycloudflare.com/api/github/webhook"
node scripts/t004/register-app.mjs --webhook-url "$WEBHOOK_URL"
```

`--webhook-url` is required and must start with `https://`; without it the script prints its usage and exits. It serves a page at `http://127.0.0.1:3999`: open it, click **Continue to GitHub**, then **Create GitHub App**. It registers a private App with least-privilege permissions:

- Checks: read and write
- Pull requests, contents, metadata: read
- Webhook events: `pull_request`, `check_run`

It saves the App's credentials to `.secrets/github-app.json` (mode 600, git-ignored). Never commit that file.

### 5. Environment variables

| Name | Purpose |
|---|---|
| `GITHUB_APP_ID` | The App's numeric id (`id` in `.secrets/github-app.json`) |
| `GITHUB_APP_PRIVATE_KEY` | The App's private key (`pem`; `\n` escapes are accepted) |
| `GITHUB_WEBHOOK_SECRET` | Secret GitHub signs webhooks with (`webhook_secret`). Empty means every webhook is rejected. |
| `LIMPID_SKIP_BLOCKED_REVIEWS` | `true` skips the model reviews when the secret scan or the weak-crypto scan already blocks the change, which saves their cost. The reviews run once a new commit clears the scan. Default `false`: they run anyway, so the author sees every finding at once |
| `LIMPID_TRUSTED_CHECKS` | Comma-separated `appId:checkName` pairs whose results count as evidence, e.g. `15368:verify` for a GitHub Actions job named `verify` |
| `LIMPID_REVIEWER_MODELS` | Comma-separated reviewer model ids from `src/lib/review/allowlist.ts`, one per model family. `a\|b` makes `b` the backup of `a` (below) |
| `LIMPID_MODEL_PRICES` | JSON with each reviewer's `inputPerMillion` and `outputPerMillion` in USD. A model without a price is refused |
| `OPENROUTER_API_KEY`, `GROQ_API_KEY` | Only for `openrouter/...` and `groq/...` reviewers (below) |

Reviews run on Amazon Bedrock by default. If your AWS account can't call Bedrock, free hosted models can review instead, each with a price of 0:

```
LIMPID_REVIEWER_MODELS=openrouter/nvidia/nemotron-3-ultra-550b-a55b:free|openrouter/nvidia/nemotron-3.5-super-vl:free,groq/qwen/qwen3.8-27b
```

That is two reviewers, NVIDIA and Qwen, and the first has a backup. **A backup steps in only when the model before it gives no answer**: over its limit, down or too slow. A "fail" or an invalid reply is final. A backup must be the same model family, so it never changes how many families reviewed, and the ledger records each model that was tried. If no model answers, the gate stays closed and the review is due again after 90 seconds, 15 minutes, 2 hours and 12 hours; it runs when the jobs route is next called.

The free plans are small (checked 2026-12-30). OpenRouter allows 50 free requests a day over all its models, so its backup helps in an outage but not once the day's requests are used. Groq allows 100 requests a day, and 8,000 tokens a minute for this model, so a large pull request can't be reviewed there. OpenRouter requests refuse to pay. Keep the Groq account on its free plan, because a paid one would be billed.

**Pull request diffs then leave your AWS account.** NVIDIA's free models may keep prompts and train on them, so with any hosted model configured the app reviews **public repositories only** and records an error for private ones. Code goes only to the models you list, and changing the list makes every earlier pass stale.

For local development put them in `.env.local` (git-ignored) and restart `npm run dev`. For Amplify, `scripts/t004/push-secrets.sh` stores them as secrets on the `preview` environment.

Install the App on the repository you want to protect, open a pull request there, and the `limpid/gate` check appears on it.

### Recover from failures (recommended)

GitHub doesn't resend a failed webhook on its own. The `Recover` workflow (`.github/workflows/recover.yml`) runs every hour, asks GitHub to resend failed deliveries from the last 24 hours, re-checks open pull requests that nothing has checked for an hour, and runs any due jobs. GitHub can start scheduled workflows late. Don't run it much more often on Amplify's Basic plan: each run wakes the backend, and at 100 BCU-hours in a month the plan pauses it until the next month. To turn it on:

1. Set `LIMPID_DRAIN_SECRET` (at least 32 random characters) on the app, and add the same value as a repository secret with that name.
2. Set the repository variable `LIMPID_APP_URL` to your app's URL. Without it the workflow does nothing.

### 6. Require the gate

On the repository you protect, require the `limpid/gate` status check **from your Limpid App only**, and require branches to be up to date. `scripts/t004/apply-ruleset.mjs` sets this ruleset on the demo repo, with no bypass actors, so admins are blocked too.

#### GitHub sign-in (needed for human sign-off)

Sign-in uses the same GitHub App. In the App's settings on GitHub:

1. Add the callback URL `<AMPLIFY_BACKEND_URL>/auth/callback/github`. `aws amplifygen3 backend info --env preview` prints the backend URL. For the local stack, add `http://localhost:<port>/auth/callback/github` too.
2. Under account permissions, set **Email addresses** to read-only.
3. Generate a client secret.

Then replace all three `clientId` values in `amplify.jsonc` (preview, production and the local block) with your App's client ID, and give the secret to each place that needs it:

```bash
# Local stack: create this gitignored file, then add one line in your editor: GITHUB_CLIENT_SECRET=<your secret>
# `aws amplifygen3 local run` won't start without it.
mkdir -p .secrets && touch .secrets/client_secrets.env && chmod 600 .secrets/client_secrets.env
# Deployed: `aws amplifygen3 deploy` is refused until this is set.
sed -n 's/^GITHUB_CLIENT_SECRET=//p' .secrets/client_secrets.env | tr -d '\n' | aws amplifygen3 var set GITHUB_CLIENT_SECRET --secret --scope BACKEND --env preview
```

Without a real App, any value works for running the local stack; only signing in fails.

### 7. Set the rules for a repository (`.limpid.yml`)

Commit this file to the **base branch** of the repository you protect. Every key except `version` is optional.

```yaml
version: 1
# GitHub Actions check names that must pass. Replaces LIMPID_TRUSTED_CHECKS for this repository.
required_ci_checks: [test, lint]
# Who writes the code: human, anthropic, amazon-nova, openai, mistral, deepseek, qwen, moonshot, meta-llama, google, xai, zai or nvidia.
# That family's reviews don't count. Without it, a gate with model reviews stays pending.
author: anthropic
model_reviews:
  min_distinct_families: 2   # 2 to 5
scans:
  risky_patterns: block      # eval, SQL or shell injection, text aimed at the AI reviewer: warn (the default) or block
  weak_crypto: block         # MD5, SHA-1 and hard-coded keys: always block when AI reviews are on
  quantum_crypto: warn       # RSA and elliptic-curve: warn (the default) or block
human_signoff: false         # true: someone with write access must sign off on each revision
```

- The gate reads the file from the tip of the base branch, so a pull request can't change its own rules. Protect that branch.
- Apart from the CI checks and the author, the file can only make the rules stricter. The secret scan and the crypto scans can't be turned off, and `weak_crypto` can't go from block to warn.
- Any change to the rules makes earlier evidence stale. An open pull request picks up the change at its next push or check run.
- A file with an unknown key or value fails the gate and says why.
- `author` is what your maintainers declare. Limpid Gate doesn't verify it.

### 8. Deploy (maintainers)

```bash
aws amplifygen3 deploy          # deploys to the preview environment
```

## Repository layout

| Path | What it holds |
|---|---|
| `src/app/api/github/webhook/` | Webhook route |
| `src/lib/gate/` | Gate decision and reconcile logic |
| `src/lib/github/` | GitHub App client and signature check |
| `src/lib/scanner/` | Deterministic diff scanner |
| `src/lib/models/` | Bedrock model-family registry |
| `scripts/t004/` | App registration, ruleset and enforcement-proof scripts |
| `docs/proofs/` | Enforcement proof records and AWS Agent Toolkit proof |
| `docs/hackathon/` | Competition submission checklist |

## Competition links

- AWS Agent Toolkit proof: [`docs/proofs/agent-toolkit/`](docs/proofs/agent-toolkit/)
- Demo repo: [magiccreater/limpid-gate-demo](https://github.com/magiccreater/limpid-gate-demo)
- Demo video: coming with the submission
- Builder Center article: coming with the submission

## Origins

This project grew out of lessons from my earlier open-source local tool, [god-of-code-kit](https://github.com/magiccreater/god-of-code-kit). Limpid Gate is a new web application, built from scratch during the competition. The kit is used only as local developer tooling, and its files are kept out of this repository.

## License

[Apache-2.0](LICENSE)
