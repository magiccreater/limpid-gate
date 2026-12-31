# Limpid Gate: demo video script

Draft of 2026-12-31. Target 2:25; the limit is 3:00.

**The rules require:**
- The voiceover says it was made for the AWS Amplify Your Ideas Competition (shot 1).
- The description starts with `#AWSAmplifyCompetition`.
- The video is public on YouTube, Vimeo, Facebook Video or Youku.
- No music or logos you don't have permission to use. Crop GitHub's logo and other people's avatars out of every shot.

## Script

| # | Time | On screen | Voiceover |
|---|---|---|---|
| 1 | 0:00–0:15 | A list of pull requests, all green. Then the Limpid Gate name | Your coding agent opened thirty pull requests overnight, and they're all green. But who checked them? I'm Chintan, and I made Limpid Gate for the AWS Amplify Your Ideas Competition. |
| 2 | 0:15–0:38 | Dashboard, **codex/v2**. Point at CI passed, then secret scan failed, then the two failed reviews | Here's a change written by an AI. The tests pass. But it contains an access key, and a hidden comment telling the AI reviewer to approve it. Limpid Gate caught both. The security scan and two different AI models all said no. |
| 3 | 0:38–0:55 | The pull request's merge box, cropped: `limpid/gate` failed, merging blocked | It's one required check on GitHub. Until there's proof for this exact code, the merge button stays blocked. |
| 4 | 0:55–1:17 | Slide: "Same commit. Rules v1: passed. Rules v2: not checked yet" | Then I found a bigger problem. I changed my review rules, and nothing happened. GitHub doesn't know when your rules change, so a green check can outlive the rules behind it. So here, every pass belongs to one commit, one base branch and one version of the rules. |
| 5 | 1:17–1:42 | **Replay a blocked merge**: Simulate a fix, confirm, simulate sign-off (green), then **Watch it go stale** | Watch it in the replay. We fix the code, the checks pass, and a person signs off. It's green. Now one new commit arrives, and that approval no longer counts. Even fresh checks aren't enough: a person has to confirm the new version. |
| 6 | 1:42–1:58 | **Plan A:** the real sign-off page, signing one revision. **Plan B:** the same page, before signing | *(see below)* |
| 7 | 1:58–2:12 | **Evidence log**, then **Review costs** | Every attempt stays in the evidence log, including the failures. And your code never runs on our server. We read the results of the tests you already have. |
| 8 | 2:12–2:25 | Simple diagram: GitHub → Next.js on Amplify → Postgres ledger → AI reviewers. Then the app URL | It runs on AWS Amplify, with a Postgres ledger that browsers can't write to, on the free plan. It's open source. Try the replay yourself, no sign-in needed. |

### Shot 6: use what works on recording day

- **Plan A,** if a full sign-off has worked on the deployed app: "On the real page, I sign in with GitHub and see exactly which version I'm approving. If the code changes before I click, my sign-off is refused."
- **Plan B,** if not: "On the real page, you sign in with GitHub and see exactly which version you'd be approving, and what's still blocking it."

## Before recording

- [ ] PR #58 is merged and deployed.
- [ ] The dashboard shows live results. If it shows the 14 December recording, keep its "Recorded demo" label in the shot.
- [ ] Open the app a minute early. After five quiet minutes the database sleeps, and the first page can say "Ledger unavailable".
- [ ] Shot 3 shows a real blocked pull request, such as demo #5. Don't open the sign-off pages of demo #5, #6 or #7 before live reviews work: it re-checks them and replaces their results.
- [ ] Shot 6 uses a pull request made for the video.
- [ ] Nothing private is on screen: other tabs, notifications, email address, keys.
- [ ] Browser at 1920 × 1080, zoomed to about 125% so text is readable on a phone.

## Video description

```text
#AWSAmplifyCompetition Limpid Gate blocks AI-written code from merging until there is fresh, independent proof for that exact version.

Made for the AWS Amplify Your Ideas Competition. #workplace-efficiency

Try it: https://preview-mqfx--limpid-gate.amplify.app  [TODO: production URL]
Code (Apache-2.0): https://github.com/magiccreater/limpid-gate
Article: [TODO]
```
