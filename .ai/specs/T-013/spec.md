---
id: T-013
type: feature
title: Sign-in, install flow and .limpid.yml policy loading
risk: high
status: in-progress
---

# T-013a · `.limpid.yml` policy loading

## Why
The required checks came from one server setting, and only our demo commits had a trusted author record. Any other repository with reviews on would stay on "Authorship unverified" forever, so nobody else could install the gate.

## Acceptance criteria
- AC-131, AC-132: The file is parsed strictly. Anything unknown, duplicated or malformed makes the whole file invalid.
- AC-133, AC-134: The file chooses the CI checks and names the author. For everything else it can only add to the server's rules. The author's family never counts.
- AC-135: With no declaration, an invalid file or a fork, authorship stays unverified. Our reviewed record of exact commits wins over the file.
- AC-136, AC-137: Any change to the effective rules changes the policy version, so older evidence is stale (adversarial test 10).
- AC-138: An invalid file fails the gate with its reason. The ledger records it as its own revision, so a repaired file needs fresh evidence.
- AC-139: Models are called only when at least two independent families are eligible.
- AC-142: An invalid file stops paid reviews, and the review job waits instead of finishing.
- AC-143: An oversized file is refused without downloading all of it.
- AC-140: The file is read from the base branch's tip. Only a 404 means "no file"; any other error is retried.
- AC-141: Any GitHub Actions check run triggers a reconcile, because a file can require any of them.

## Known limits
- `author` is a maintainer's declaration for the whole repository, not proof of who wrote a commit.
- A push to the base branch sends us no event, so an open pull request picks up new rules at its next event. The ruleset's "branch up to date" requirement forces one before a merge.

## Still to do in T-013
Sign-in, linking a user to an installation, sign-off writes, and the screens.
