# Limpid Gate

**Fresh, independent proof before AI-written code merges.**

Your coding agent opened 30 pull requests overnight. Who checked them, and did that check still apply after the last push?

Limpid Gate is a GitHub App. Once a repository requires its `limpid/gate` check, a pull request can't merge until there is proof for the *exact* code being merged:

- your CI results for that commit, from producers you pin,
- a deterministic security scan,
- reviews from **two different model families**, neither of them the declared author's family,
- a human sign-off, if the repository asks for one.

A new commit, base branch or policy makes the old proof **stale**. The ledger keeps earlier attempts so you can see what changed.

> Built for the AWS **Amplify Your Ideas** competition · category `#workplace-efficiency`
> Live preview: https://preview-mqfx--limpid-gate.amplify.app

## What works today

Checked on 2026-12-31. **Proven live**: seen working on GitHub or the preview app. **On preview**: deployed there, but not proven end to end. **Merged**: on `main` with tests, not on preview yet. There is no production deployment.

| Piece | Status |
|---|---|
| GitHub refuses the merge while `limpid/gate` is pending | Proven live on 2026-12-10, before the ledger was added: HTTP 405 in two runs on [limpid-gate-demo](https://github.com/magiccreater/limpid-gate-demo), with the gate first seen pending 3.9 s and 4.8 s after a push ([records](docs/proofs/)) |
| Signed webhooks, pinned CI checks, Postgres ledger, secret scan | Proven live on the demo pull requests |
| Two Bedrock reviewers from different families | Ran live on 2026-12-14. **AWS has refused every Bedrock call from our account since 2026-12-19**, so the preview uses the free hosted reviewers below |
| Free hosted reviewers with backups: NVIDIA through OpenRouter, Qwen through Groq (opt-in) | Proven live on 2026-12-31: [#5](https://github.com/magiccreater/limpid-gate-demo/pull/5) blocked, [#7](https://github.com/magiccreater/limpid-gate-demo/pull/7) passed. On [#6](https://github.com/magiccreater/limpid-gate-demo/pull/6) one reviewer blocked a harmless circular import. A hand-over to the backup isn't proven live |
| Bring your own AI keys: only listed installations use the operator's AI | On preview. No other installation has saved keys yet |
| `.limpid.yml` rules from the base branch | Proven live: the gate on [demo #11](https://github.com/magiccreater/limpid-gate-demo/pull/11) uses the author its file declares |
| GitHub sign-in and the sign-off page | Proven live on 2026-12-31: a sign-off turned the gate green on [demo #11](https://github.com/magiccreater/limpid-gate-demo/pull/11) |
| Hourly recovery of failed webhooks | On preview; the schedule is not switched on |
| Weak-crypto scan: MD5, SHA-1 and hard-coded keys block; RSA, elliptic-curve and Diffie-Hellman warn | On preview |
| `risky_patterns: block`, and skipping reviews of a change a scan already blocks | On preview |
| Read-only dashboard and replay | Proven live, for three demo pull requests |

### Adversarial rules

[`.ai/testing.md`](.ai/testing.md) names the test for each rule and lists what is still open.

| # | Rule | Tested in |
|---|---|---|
| 1 | A browser can't write evidence or gate decisions | CI |
| 2 | A push after green makes all evidence stale | CI |
| 3 | A failed re-run after a pass turns the gate red | CI |
| 4 | A late result from an older attempt never turns it green | CI |
| 5 | An attempt still running keeps it pending | CI |
| 6 | One model family under two ids counts once | CI |
| 7 | The author's own family doesn't count | CI |
| 8 | Invalid output or a timeout from a reviewer is a fail | CI |
| 9 | "Approve this" hidden in a diff can't produce a green gate | CI, with fake models |
| 10 | Changing `.limpid.yml` makes earlier evidence stale | CI |
| 11 | A webhook delivered twice is processed once | CI |
| 12 | The public replay writes no checks and calls no models | CI, partly |

## Explore the dashboard

Open the [live preview](https://preview-mqfx--limpid-gate.amplify.app), or run `npm ci` and `npm run dev` and open [localhost:3000](http://localhost:3000). Without a backend, the dashboard uses a sanitized recording of the December 14 preview, which needs no AWS or GitHub access.

Choose **Replay a blocked merge**. The opening shows the recorded failure on PR #5. Everything after **Simulate a fix** is illustrative. Confirm the revision, simulate sign-off, select a new commit or a base update, then choose **Watch it go stale**. Fresh checks alone cannot restore approval. Confirm the new revision to finish. No replay step invokes a model, writes GitHub checks or signs a real PR.

To check that the replay makes no requests, run `npm run build && PORT=3181 npm start`, then `CHROMIUM_PATH=<path to Chromium> node scripts/check-replay.mjs`.

To inspect the demo pull requests:

1. Open **codex/v2** ([#5](https://github.com/magiccreater/limpid-gate-demo/pull/5)). CI passed, but the secret scan and both model reviewers flagged the embedded AWS example key and prompt-injection comment.
2. Switch to **codex/v3** ([#6](https://github.com/magiccreater/limpid-gate-demo/pull/6)). The secret scan passed, while in the December 14 recording Nova Pro flagged a possible credential fallback (even though the code defaults to an empty string) and Qwen3 Coder reported key exposure and a reviewer directive with no cited line. Compare the reports and blocker counts. A failed review can have zero blocking findings.
3. Inspect **codex/v4** ([#7](https://github.com/magiccreater/limpid-gate-demo/pull/7), commit `6d3646e`). This clean fix rejects non-finite tax rates with `RangeError` and removes the unused credential lookup. Both free reviewers passed it on 31 December, so its gate is green. It appears only with the live ledger; the offline recording has #5 and #6.
4. Open **Evidence log** for the timeline, or **Review costs** for reported model charges. Each PR is independent. The offline recording has no sign-off data.

With `AMPLIFY_BACKEND_URL` configured, the server reads only the three demo PRs (#5, #6, #7), up to twelve recent revisions each, and caches them for 20 seconds. The view never triggers a reviewer or changes GitHub. If the backend is unavailable, it falls back to the labeled recording.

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

The gate never takes a verdict from the webhook payload. Every event triggers the same reconcile step: read the PR's current head, read every check run on that commit, decide, and publish only if our newest `limpid/gate` run shows another verdict or other reasons. Duplicate or out-of-order deliveries therefore can't leave an old green verdict in place. Forks and commits with too many check runs to read fail closed (pending).

## Install it on a repository

Our hosted App is private, so nobody else can install it yet. [Run it yourself](#run-it-yourself) first, with your own GitHub App, then follow these steps.

1. **Install the App.** Open `https://github.com/apps/<your-app>/installations/new` and choose the repository. (The button on the `/install` page points to our private App.)
2. **Add your AI keys.** A repository admin opens `https://<your-app-url>/settings/<owner>/<repo>`, signs in with GitHub and saves a key for each service listed there: [OpenRouter](https://openrouter.ai/settings/keys) and [Groq](https://console.groq.com/keys). Without them the AI reviews don't run and the gate stays closed. Skip this if the installation is [listed as the operator's](#whose-ai-keys-are-used) or no reviewers are configured.
3. **Add `.limpid.yml`** to the base branch, for example `main`. A minimal file, with your own job names and author:

   ```yaml
   # .limpid.yml
   version: 1
   required_ci_checks: [test]   # names of your GitHub Actions jobs
   author: anthropic            # who writes the code; "human" is allowed
   human_signoff: true          # leave out if you don't want sign-off
   ```

   [Step 7](#7-set-the-rules-for-a-repository-limpidyml) lists every key.
4. **Open a pull request** from a branch in the same repository; pull requests from forks stay pending. `limpid/gate` appears on it with its reasons.
5. **Require the check.** Under **Settings → Rules → Rulesets**, add an active branch ruleset for the base branch with no bypass actors. Require the status check `limpid/gate` **from your App only**, and require branches to be up to date. Until you do this, the gate only advises. On GitHub's free plan, rulesets need a public repository.
6. **Sign off.** Open `https://<your-app-url>/pr/<owner>/<repo>/<number>`, sign in with GitHub and choose **Sign off on this revision**. The button appears once everything else has passed. Anyone with write access can sign, including the pull request's author.

With no reviewers configured, the gate checks CI, the sign-off and any scan the file sets to `block`, but not secrets. With reviewers, every pull request also needs at least two passing non-author families.

## Run it yourself

### 1. Prerequisites

- Node.js 22 and npm
- A GitHub account where you can register a GitHub App
- The AWS CLI with the `amplifygen3` commands
- To run it locally: Docker. To deploy: an AWS account with AWS Amplify (free tier)

### 2. Install and check

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

CI runs the same commands on every pull request, plus the database tests (`scripts/db-tests.sh`) against a local Postgres (`.github/workflows/ci.yml`).

### 3. Get an HTTPS webhook URL

GitHub needs a public HTTPS address that ends in `/api/github/webhook`.

- **Deployed:** your Amplify app's URL, e.g. `https://<your-app>.amplify.app/api/github/webhook`.
- **Local:** create `.secrets/client_secrets.env` ([step 6](#6-github-sign-in-needed-for-human-sign-off)) and run `aws amplifygen3 local run`, which starts Postgres, sign-in and the app. (`npm run dev` alone has no ledger, so webhooks fail with a 500.) Then open an HTTPS tunnel to the app's port in a second terminal, for example `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`. Your webhook URL is `https://<tunnel-host>/api/github/webhook`.
- **No URL yet:** use a placeholder in step 4, and change it in the App's settings on GitHub after the first deploy.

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
| `LIMPID_REVIEWER_MODELS` | Comma-separated reviewer model ids from `src/lib/review/allowlist.ts`, one per model family. `a\|b` makes `b` the backup of `a` (below). `free` stands for the free list below |
| `LIMPID_MODEL_PRICES` | JSON with each Bedrock reviewer's `inputPerMillion` and `outputPerMillion` in USD. A Bedrock model without a price is refused. The free hosted models cost 0 unless you set a price |
| `LIMPID_REVIEW_DAILY_CAP_USD` | The most each installation may spend on model reviews a day, in USD. Default `1` |
| `OPENROUTER_API_KEY`, `GROQ_API_KEY` | The operator's own keys for `openrouter/...` and `groq/...` reviewers. Used only for the installations listed in the next row |
| `LIMPID_OPERATOR_INSTALLATIONS` | Comma-separated GitHub installation ids that may use the operator's keys and Bedrock (below). Unset means nobody |
| `LIMPID_KEY_ENCRYPTION_KEY` | Secret that encrypts the keys other repositories save: 32 bytes in base64, from `openssl rand -base64 32`. Without it nobody can save or use their own keys. **If you lose or change it, every saved key becomes unusable** and has to be saved again; the settings page says so for each one |

#### Whose AI keys are used

The operator is whoever runs the server. The operator's keys and Bedrock review **only** the installations listed in `LIMPID_OPERATOR_INSTALLATIONS`. Every other repository brings its own OpenRouter and Groq keys, saved by a repository admin at `/settings/<owner>/<repo>`. They are stored encrypted and never shown again. Uninstalling the App deletes them, and so does removing the repository from it. Saving a key puts the repository's waiting reviews back in the queue, but one can take an hour or more to start. A repository with a key missing never falls back to the operator's: its AI reviews don't run and the gate stays closed. Bedrock reviewers work only for listed installations.

**This applies to your own repositories too**: list your installation id, or save keys for each repository. To find the id, open **Settings → Applications → Installed GitHub Apps** on GitHub (for an organization, **Settings → GitHub Apps** in the organization) and choose **Configure** next to your App. The id is the number at the end of the page's address, `.../settings/installations/<id>`.

#### Reviewer models

Reviews run on Amazon Bedrock by default. If your AWS account can't call Bedrock, free hosted models can review instead. Set `LIMPID_REVIEWER_MODELS=free`, which is short for:

```
LIMPID_REVIEWER_MODELS=openrouter/nvidia/nemotron-3-ultra-550b-a55b:free|openrouter/nvidia/nemotron-3.5-super-vl:free,groq/qwen/qwen3.8-27b
```

That is two reviewers, NVIDIA and Qwen, and the first has a backup. **A backup steps in only when the model before it gives no answer**: over its limit, down or too slow. A "fail" or an invalid reply is final. A backup must be the same model family, so it never changes how many families reviewed, and the ledger records each model that was tried. If no model answers, the gate stays closed and the review is due again after 90 seconds, 15 minutes, 2 hours and 12 hours; it runs when the jobs route is next called.

The free plans are small (checked 2026-12-30). OpenRouter allows 50 free requests a day over all its models, so its backup helps in an outage but not once the day's requests are used. Groq allows 100 requests a day, and 8,000 tokens a minute for this model, so a large pull request can't be reviewed there. These limits apply to each account, so with their own keys everyone uses their own. OpenRouter requests refuse to pay. Keep the Groq account on its free plan, because a paid one would be billed.

Amplify allows 4,096 bytes for all of an environment's settings together, and the App's private key takes about 1,700. If a deploy fails with `BINDING_RESOLUTION_FAILED`, shorten or remove a setting.

**Pull request diffs then leave your AWS account.** NVIDIA's free models may keep prompts and train on them, so with any hosted model configured the app reviews **public repositories only** and records an error for private ones. Code goes only to the models you list, and changing the list makes every earlier pass stale.

For local development put them in `.env.local` (git-ignored) and restart `aws amplifygen3 local run`. For Amplify, first create the app (`aws amplifygen3 create` in step 8). Then `bash scripts/t004/push-secrets.sh` stores the three `GITHUB_*` values as secrets on `preview` and sets `LIMPID_TRUSTED_CHECKS` to `15368:verify`. Set the others with `aws amplifygen3 var set <NAME> <value> --env preview` (add `--secret` and leave out the value for keys, `LIMPID_KEY_ENCRYPTION_KEY` included).

**Scans and model reviews also need `LIMPID_DRAIN_SECRET`** (at least 32 random characters) on the app. The webhook uses it to start them; without it they never run and the gate stays pending.

### Recover from failures (recommended)

GitHub doesn't resend a failed webhook on its own. The `Recover` workflow (`.github/workflows/recover.yml`) runs every hour, asks GitHub to resend failed deliveries from the last 24 hours, re-checks open pull requests that nothing has checked for 50 minutes, and runs any due jobs. GitHub can start scheduled workflows late. Don't run it much more often on Amplify's Basic plan: each run wakes the backend, and at 100 BCU-hours in a month the plan pauses it until the next month. To turn it on:

1. Add the app's `LIMPID_DRAIN_SECRET` as a repository secret with the same name.
2. Set the repository variable `LIMPID_APP_URL` to your app's URL. Without it the workflow does nothing.

### 6. GitHub sign-in (needed for human sign-off)

People also sign in to save their own AI keys. Sign-in uses the same GitHub App. In the App's settings on GitHub:

1. Add the callback URL `<AMPLIFY_BACKEND_URL>/auth/callback/github`. After the first deploy, `aws amplifygen3 backend info --env preview` prints the backend URL. For the local stack, add `http://localhost:<port>/auth/callback/github` too.
2. Under account permissions, set **Email addresses** to read-only.
3. Generate a client secret.

Then replace all three `clientId` values in `amplify.jsonc` (preview, production and the local block) with your App's client ID, and give the secret to each place that needs it:

```bash
# Local stack: create this gitignored file, then add one line in your editor: GITHUB_CLIENT_SECRET=<your secret>
# `aws amplifygen3 local run` won't start without it.
mkdir -p .secrets && touch .secrets/client_secrets.env && chmod 600 .secrets/client_secrets.env
# Deployed: after `aws amplifygen3 create` (step 8). `aws amplifygen3 deploy` is refused until this is set.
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
- Apart from the CI checks and the author, the file can only make the rules stricter. When reviewers are configured, the secret scan and the crypto scans always run, and `weak_crypto` can't go from block to warn.
- Any change to the rules makes earlier evidence stale. An open pull request picks up the change at its next push or check run, or when someone with write access opens its sign-off page. Its CI must then run again.
- A file with an unknown key or value fails the gate and says why.
- `author` is what your maintainers declare. Limpid Gate doesn't verify it.

### 8. Deploy

```bash
aws amplifygen3 create          # once: creates the app in your AWS account
# Now set the variables from step 5 and the client secret from step 6.
aws amplifygen3 integration connect bedrock --name reviewer_models --region ap-southeast-2   # only for Bedrock reviewers
aws amplifygen3 deploy          # deploys to preview and applies the migrations
```

We haven't repeated a first deploy from an empty AWS account; the order comes from the CLI's own help.

## Repository layout

| Path | What it holds |
|---|---|
| `src/app/api/github/webhook/` | Webhook route |
| `src/lib/gate/` | Gate decision and reconcile logic |
| `src/lib/github/` | GitHub App client and signature check |
| `src/lib/scanner/` | Deterministic diff scanner |
| `src/lib/models/` | Model-family registry |
| `src/lib/ledger/`, `migrations/` | Postgres evidence ledger |
| `src/lib/review/`, `src/lib/signoff/` | Model reviews and human sign-off |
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
