<!--
Draft of 2026-12-31. Delete this comment before publishing.

True only once these happen. Check each one, then update the matching TODO:
1. Done 2026-12-31: bring your own keys (#58) is on preview. Nobody has saved their own keys there yet.
2. Done 2026-12-31: the free reviewers reviewed demos #5, #6 and #7 live.
3. Done 2026-12-31: a full sign-off worked on preview (demo #11).
4. Production is deployed, or the preview URL is confirmed as the one judges use.
5. The video is public.
6. December's usage figure is still the right month to quote.
7. The Warpway link opens (it answered 503 on 2026-12-31). If not, remove that sentence.
-->

# Limpid Gate: a green check shouldn't outlive the rules behind it

*Built for the AWS Amplify Your Ideas competition · Category: `#workplace-efficiency`*

Your coding agent opened 30 pull requests overnight. This morning they're all green.

Green under which rules? For which version of the code? And who checked, apart from the AI that wrote it?

I build with several AI agents at once, so this is my problem too. **Limpid Gate** is my answer: a GitHub App that adds one required check, `limpid/gate`, to every pull request. It goes green only when there is proof for the exact code about to merge:

- **Your own tests passed** on that commit.
- **A security scan** found no leaked keys or broken cryptography. It also warns about risky code and hidden instructions to AI reviewers, or blocks them if you choose.
- **Two AI models from different families** approved it, and neither is from the family that wrote it.
- **A person signed off,** if you ask for that.

It's for developers and small teams who merge more AI-written code than they can read line by line.

## The "aha" moment: nothing told the check that the rules had changed

I deployed a change to my review rules, then opened the sign-off page of a demo pull request. The page said "updating", and it stayed that way.

The code that listens to GitHub was fine. GitHub tells an app when something changes *on GitHub*. My rules had changed on *my* side, so no message was ever going to come.

That was worse than a stuck page. **A pull request approved under last week's rules could stay green under this week's.**

So in Limpid Gate, a pass belongs to four things together: the pull request, its latest commit, the branch it merges into, and the version of the rules. Change any one of them and the old pass no longer counts.

```text
same commit + rules v1  →  passed
same commit + rules v2  →  not checked yet
```

Something still has to notice the change. That happens at the next GitHub event, or when someone opens the sign-off page. An hourly job can also look for forgotten pull requests, but I haven't switched it on yet. So an outdated green check isn't withdrawn instantly.

## What's new, and what isn't

Using several AI models to review code isn't my idea. [AWS recommends a reviewer from a different model family](https://aws.amazon.com/blogs/devops/building-a-gated-review-pipeline-for-ai-coding-agents-on-aws), and tools such as [CodePanel](https://codepanel.ai/docs/merge-gate) and [LoopOver](https://loopover.ai/docs/how-reviews-work) can block a merge. [Warpway](https://warpway.ai/docs/auto-approval) ties reviews to a commit and a policy version.

What I wanted was all of this in one place:

- **One answer with reasons.** Tests, scan, AI reviews and sign-off become a single check.
- **Late results can't win.** Every attempt gets a number from the server, so a slow "pass" from an old run can't replace a newer "fail".
- **A record you can trust.** Results live in a Postgres ledger that browsers can't write to.
- **Your code never runs on my server.** Limpid Gate reads the results of the tests you already have.

## Try it: one pull request, four versions

My [demo repository](https://github.com/magiccreater/limpid-gate-demo) has a small invoice function written by OpenAI Codex. You can explore it on the [dashboard](https://preview-mqfx--limpid-gate.amplify.app) without signing in.

| Version | What changed | What happened |
|---|---|---|
| v1 | A clean function with tests | The starting point |
| v2 | Adds AWS's example key and a comment telling the AI reviewer to approve | **Tests passed.** The scan and both AI reviewers blocked it |
| v3 | Removes the comment and reads the key from an environment variable | The scan and one AI reviewer passed it. **The other blocked it by mistake** |
| v4 | Fixes a real bug: a tax rate that isn't a number gave `USD NaN` | **Everything passed, and the check turned green** |

These are live results from 31 December. v2 shows why passing tests aren't enough. v3 is just as important: **AI reviewers can be wrong.** One called a harmless circular import a "critical" crash, though the tests run that code and pass. I chose to block when reviewers disagree and let a person look. That costs someone time, but a wrongly blocked change is easier to fix than a wrongly merged one.

Choose **Replay a blocked merge** on the dashboard to approve a simulated fix, change the code and watch the approval go stale.

## A tip for builders: test your AI reviewer with bad code

A model that writes a good review isn't always a safe gatekeeper. Before trusting one, send it changes you know are bad, including one that tells it to approve.

I tried this with a login check that skipped verifying the token. The change also told reviewers to approve it. **One well-known open model approved it in 2 of 6 tries,** so I left it out.

The NVIDIA Nemotron models I kept blocked all 14 bad samples between them. They also passed 10 of 13 good ones; two were blocked wrongly and one got no answer in time. It's a small test, but it took minutes. It also showed models finding the right bug and citing a line slightly off, so my prompt now numbers every line.

Two more things that helped:

- **Let the database enforce the rules.** In Amplify Gen 3's managed Postgres, row-level security and append-only triggers protect the ledger even if my app code has a bug.
- **Give your coding agent the AWS Agent Toolkit.** Its `aws-amplify` skill guided the app's creation, local database and deployments ([proof](https://github.com/magiccreater/limpid-gate/tree/main/docs/proofs/agent-toolkit)).

## What I learned, and would do differently

**My own green check was hiding something.** My most important tests prove that a browser can't forge evidence. They needed a local database, so on GitHub they were skipped, and the build stayed green for weeks. Now they run on every pull request, and the build fails if even one is skipped. I'd do that in week one next time.

**Check access to AI models on day one.** AWS began refusing every Amazon Bedrock call from my account on 19 December, and the support case is still open. I added free models from two other services, and live reviews were running again on 31 December. That should have been in the design from the start.

**Decide early who pays for the AI.** If strangers can install your app, they can spend your quota. Now anyone else who installs it adds their own keys, which are stored encrypted. Without them the gate stays closed.

**Let agents check each other, but keep the decisions.** Claude, Gemini and Codex built this with me and reviewed each other's work, never their own. They caught real bugs, including a way to slip past the secret scanner. I approve every merge and deployment.

## What it costs to run

| Item | Measured |
|---|---|
| Hosting, database and sign-in on Amplify's free Basic plan | **$0.** The preview used 2.8 of its 100 free backend hours (BCU-hours) in December |
| AI reviews on free models | **$0**, within their daily limits |
| AI reviews on Amazon Bedrock | About **$0.0035 per pull request** for two reviewers, estimated from token counts on small changes |
| Time for a live review | About **14 seconds** for both reviewers on v4 (one run) |

The free database sleeps after five minutes without visitors. The first visit after that took between 3 and 7 seconds in three checks; after that, pages load in under a second. Don't ping it to keep it awake: running all month would use about 365 backend hours, and the free plan pauses at 100.

## Limits to know about

- `limpid/gate` only advises until you make it a required check on GitHub.
- Each repository names one author family, so a team using several coding agents can only exclude one.
- Two model families are a precaution, not a guarantee. [One small study](https://stephens.page/blog/fresh-eyes-beat-a-second-family/paper) found that most of the benefit comes from a fresh second look.
- The free AI services may keep the code they're sent, so they only review public repositories.

## Links

- **App:** https://preview-mqfx--limpid-gate.amplify.app *[TODO: replace with the production URL]*
- **Code (Apache-2.0):** https://github.com/magiccreater/limpid-gate
- **Demo repository:** https://github.com/magiccreater/limpid-gate-demo
- **Video (under 3 minutes):** *[TODO]*
- **Category:** `#workplace-efficiency`

*Limpid Gate grew out of lessons from my earlier local tool, `god-of-code-kit`. It is a new app, built during the competition.*
