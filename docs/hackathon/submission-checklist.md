# Submission checklist: AWS Amplify Your Ideas

From the official Rules tab, read on 2026-12-11. Deadline: **2027-01-15, 11:59 PM PT** (2027-01-16, 8:59 PM NZ). Our target: submit 2027-01-13, feature freeze 2027-01-09.

## Ship gate (pass/fail, no exceptions)

- [ ] Live on AWS Amplify at a public URL **at the time of evaluation** (judging runs 2027-01-16 to 2027-02-12, plus the finalist revision week).
- [ ] Reachable by human judges **and the AI scoring system**: main pages work with no sign-in and render their text on the server.
- [ ] The free-tier backend stays available until judging ends. From the [Amplify pricing page](https://aws.amazon.com/amplify/pricing/), read on 2026-12-29:
  - Basic allows 100 BCU-hours a month per backend, then pauses it until the next month. Awake at the 0.5 BCU minimum all month is about 365, so **never ping it around the clock**.
  - It sleeps after 5 minutes without traffic, and the next request wakes it.
  - The hourly `Recover` workflow is also the uptime check: a failed run means the app or its backend is down. At 5 to 10 awake minutes a run it uses about 31 to 62 BCU-hours a month.
  - Read `BCU-hours this month` in `aws amplifygen3 app get --app limpid-gate` every few days. It covers every environment, so preview counts too.
- [ ] Every requirement below is in the submission.

## Requirements

- [ ] AWS Agent Toolkit with the Amplify skill installed and **used to build the app**; proof in [`docs/proofs/agent-toolkit/`](../proofs/agent-toolkit/).
- [ ] Amplify front end, built on the Amplify free tier.
- [x] Public GitHub repo with an approved OSI licence (Apache-2.0).
- [ ] README that lets someone else run the code.
- [ ] Original work, built during the Submission Period (from 2026-12-07, 5 PM PT), not published before. Earlier tooling stays out of this repo.
- [ ] Category tag `#workplace-efficiency` on the Builder Center project.
- [ ] Demo video under 3 minutes:
  - [ ] Spoken mention that it was made for the AWS Amplify Your Ideas Competition.
  - [ ] `#AWSAmplifyCompetition` at the very start of the description.
  - [ ] Public on YouTube, Vimeo, Facebook Video or Youku.
  - [ ] No third-party trademarks, copyrighted music or other material without permission.
- [ ] Article of 500+ words published on AWS Builder Center, covering:
  - [ ] (a) overview: why it matters and the problem it solves
  - [ ] (b) a key insight or "aha" moment
  - [ ] (c) a tip or resource for the builder community
  - [ ] (d) what we learned and would do differently
  - [ ] (e) the measured cost of running the app
  - [ ] (f) the app category
  - [ ] (g) links to the live app, this repo and the video

## Scoring (25% each; ties go to the higher innovation score)

- **Technical innovation and originality:** show the five things GitHub's stale-approval setting can't do.
- **Craft and execution:** clean UI, error handling, CI green, this README.
- **Usefulness and impact:** a named user and measured numbers (push to pending, cost per PR).
- **Creativity and storytelling:** the v1 → v2 → v3 story, with an honest "aha" moment.
