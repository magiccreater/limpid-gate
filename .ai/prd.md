# Product requirements

The full plan, including schedule and business notes, is kept outside this public repo at `god-of-code-kit/Limpid-Gate-Plan.md` on Chintan's machine. This file is the public summary.

- **Product / purpose**: a GitHub App that blocks AI-written pull requests from merging until there is fresh, independent proof for the exact commit: the customer's own CI results, a deterministic secret and pattern scan, and reviews from at least two model families other than the author's, then a human sign-off. Any new push or policy change makes the old proof stale.
- **Users and their goals**: engineering leads and platform teams (20–500 engineers) whose coding agents open PRs. They want to know who checked each change, on what evidence, and whether that check still applies to the code being merged.
- **Core features** (must have): the `limpid/gate` required check; evidence bound to `(PR, head sha, base sha, policy version)`; server-assigned attempt numbers so late results never count; a model-family quorum excluding the author's family; human sign-off before green; an append-only evidence ledger; a dashboard with the PR timeline.
- **Non-functional requirements**: never runs customer code; untrusted text (diffs, PR bodies, model output) never gets authority; invalid model output counts as fail; hard daily Bedrock budget cap; runs on Amplify Gen 3 (Next.js, managed Postgres with RLS, Lambda worker) and Amazon Bedrock in ap-southeast-2.
- **Out of scope** (hackathon): fork PRs, merge queues, running tests ourselves, "try it on any public PR", task boards and importers.
- **Success metrics**: the 12 adversarial tests in `testing.md` pass in CI; v1 → v2 → v3 demo works on real GitHub with real Bedrock; measured cost per PR; a stranger installs it without help.
- **Deadline**: submit by 2027-01-13 (hackathon deadline 2027-01-15).
