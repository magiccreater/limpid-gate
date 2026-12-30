---
id: T-028
type: feature
title: Skip model reviews of a change a scan already blocks
risk: medium
status: in-review
---

# T-028 · Skip reviews of a blocked change

## Why
Free hosted models allow about 50 reviews a day. A change with a secret or weak crypto fails the gate whatever the models say, yet both were still asked.

## Decisions
- **Off by default** (`LIMPID_SKIP_BLOCKED_REVIEWS`). With it on, the author sees the models' findings only after fixing the scan's. Demo v2 also needs its reviews: it shows the gate failing while its diff tells reviewers to approve.
- **Only the server's own blocking scans count**: secrets, and MD5, SHA-1 or hard-coded keys. A repository's file can't lower those, and changing them starts a new revision, so a skipped revision can never be the one that passes. `risky_patterns: block` in `.limpid.yml` doesn't skip reviews.
- **No review is recorded**, so the gate can't mistake a skipped review for a passed one.

## Acceptance criteria
- AC-280: with the setting on and a blocking secret or weak-crypto finding, no model is asked and the gate fails.
- AC-281: with it off, the change is reviewed as before.
- AC-282: with it on, a change with no blocking finding, or only a warning, is reviewed as before.
- AC-283: a new commit that clears the scan is reviewed and can pass.
- AC-284: only `true` turns it on; any value but `true`, `false` or empty is refused.

## Left as they are
- A new base commit still means new reviews for every open pull request. Reusing the old ones would break the gate's first rule.
- Changes to documentation only are still reviewed. Skipping them would let a change pass with no review.

## Rollout
No migration. Set the variable to turn it on; unset it to go back.
