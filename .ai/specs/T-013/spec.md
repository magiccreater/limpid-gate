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

# T-013b · Sign-off (backend)

## Decisions
- **Access is checked live, not stored.** Each request asks GitHub whether the signed-in person's GitHub account can write to the repository now. So there is no "link your installation" step, and `installation_members` stays unused for sign-off.
- **The GitHub account comes from the auth service** (`/auth/list-accounts`), by id, not from anything the browser sends. Email-only users can't sign off.
- **The PR's author may sign off.** AI-written PRs are often opened from their owner's own account, so refusing the author would lock out solo maintainers.

## API for the screens (Gemini)
`/api/repos/{owner}/{repo}/pulls/{number}/signoff`, same origin, session cookie. On a deployed app the browser client must be created with `{ auth: { sessionStore: "cookie" } }`, and the root page must create it.

- `GET` → 200 `SignoffView` (`src/lib/signoff/handler.ts`): `state` is `ready`, `signed`, `waiting`, `updating`, `not_required` or `closed`, plus `reasons`, `revisionId`, `headSha`, `baseSha`, `signoffs`, `login`. If the ledger's revision isn't the one GitHub shows, our own page's request re-checks the PR first, so `updating` means that attempt failed or is waiting to retry.
- `POST {"revisionId": n}` with the id from `GET` → 200 `{signed, published, view}`. `published: false` means the sign-off is saved and GitHub will follow.
- 401 `signed_out`, 403 `no_github_account` or `cross_site`, 404 `not_found` (no PR, not installed or no write access), 409 `changed` or `not_ready` (with a fresh `view`), 502 `unavailable`.

## Acceptance criteria
- AC-151: With evidence ready, a writer's sign-off turns the gate green and is recorded once.
- AC-152, AC-160: Signed out, no GitHub account, no write access, not installed: nothing is written, and the last ones give the same answer.
- AC-153: Another site can't use the person's session.
- AC-154: No sign-off before the other evidence passes.
- AC-155, AC-156, AC-162: A new head, base, policy or evidence after the page loaded refuses the sign-off.
- AC-157: The view says when a sign-off isn't needed or possible.
- AC-158: The sign-off is kept if publishing fails.
- AC-159: The GitHub id comes from the live session's linked account.
- AC-161, AC-163: The write is atomic in Postgres, and browsers can't call it.
- AC-164: Our own page's `GET`, for someone who can write, catches up a PR whose recorded revision is missing or behind GitHub. Other sites and non-writers can't trigger it.
- AC-165: Refreshing the page doesn't hurry a re-check that is waiting to retry.

## Known limit
A sign-off belongs to the revision. If a check is re-run on the same revision and passes again, the earlier sign-off still counts.

## Still to do in T-013
- Turn on GitHub sign-in in `amplify.jsonc`. It needs the App's client secret, so it waits for Chintan.
- The screens.
