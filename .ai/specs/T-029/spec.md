# T-029: bring your own AI keys

Owner's decision, 2026-12-31: nobody else may use the operator's AI. Everyone else reviews with their own keys.

## Rules
1. **The operator's keys and Bedrock are for listed installations only.** `LIMPID_OPERATOR_INSTALLATIONS` is a comma-separated list of GitHub installation ids. Unset or empty means nobody. Anything but positive integers throws at startup.
2. **Every other repository needs its own keys**, one for each hosted service (OpenRouter, Groq) that the configured reviewers and their backups use. Never mix: a repository with some of its keys missing doesn't fall back to the operator's.
3. A listed installation always uses the operator's keys; its repositories can't save keys.
4. **No key means no pass.** The reviewers record the error "AI key missing" once, the gate stays closed, no model is called, and the job is due again in an hour with its attempts back at 0. Such jobs are taken only after every other due job, so they never hold up other reviews.
5. The reviewer list, the free-models-only routes, the public-repositories-only rule and the budget are the same for everyone. A repository can't choose models.
6. If the configured reviewers include a Bedrock model, an unlisted repository can't be reviewed; the error says so.

7. **Saving a key gets waiting reviews going again.** In the same database transaction, the review jobs of that repository's open pull requests (current revision only) become pending and due now with 0 attempts, unless the reviewers' answers are final: a fail or an invalid reply from any attempt, or a job that ended with every reviewer passing. A pass is never asked for again. These jobs too are taken after every other due job, because the saved key may be one of two, or be refused. This doesn't start the queue: the job runs at the next webhook or hourly run, if the schedule is on, so nothing promises a time.
8. **A key saved during a run** doesn't touch that run or its lease. The run may have used the old key, so unless the answer is final the job is due again as soon as it ends, with 0 attempts. If the run died, the next one takes over when the lease ends. A dead run's budget reservation still counts as spent.
9. **Reopening.** A job whose pull request was closed, or on other commits when it ran, ends. When the same revision is seen open again, a job that ended without a final answer is queued again.
10. When the App is uninstalled (GitHub's signed `installation` event, action `deleted`), all of that installation's keys are deleted. When repositories are removed from it (`installation_repositories`, action `removed`), theirs are. The ledger keeps its history.

## Storage
- Keys belong to one repository: (GitHub installation id, GitHub repository id, service). A repository id under another installation is a different row.
- AES-256-GCM with a random 96-bit nonce. The master key is `LIMPID_KEY_ENCRYPTION_KEY` (32 bytes, base64), a server secret that never enters the database. Installation, repository and service are the additional data, so a copied row doesn't decrypt elsewhere. The stored value starts with `v1:`.
- Table `repo_ai_keys`: RLS on, no access for browsers, server role only. Deleting a key deletes the row.
- A key is never logged, returned by an API, put in an error, evidence or a check run, or shown in part. The API says only whether each one is saved, when, and whether it can be used. Limit: a reply that repeats part of a key can't be recognised (AC-297).
- No master key: saving answers 503, and saved keys can't be used, so the gate stays closed. A value that doesn't decrypt counts as missing.

## API: `/api/repos/{owner}/{repo}/ai-keys`
Signed-in GitHub account with **admin** permission on the repository, checked live on every request. One 404 answer for "no such repository", "not installed" and "not an admin", as in sign-off. PUT and DELETE need `sec-fetch-site: same-origin`. Replies are `private, no-store`.

- `GET` → 200 `KeysView`: `{ "mode": "own" | "operator", "canSave": boolean, "blocked": "bedrock" | null, "services": [{ "service": "OpenRouter" | "Groq", "savedAt": string | null, "needed": boolean, "usable": boolean }] }`. `services` lists each service that the configured reviewers need or that has a stored key. `needed`: a reviewer or backup uses it. `savedAt`: when the stored key was saved, whether or not it can be used. `usable`: a key is stored and opens; false without a master key. `canSave` is false in operator mode or without a master key; GET still answers 200 then. `blocked` is `"bedrock"` when an unlisted installation can't be reviewed because a configured reviewer or backup is a Bedrock model. So an admin can always see and delete every stored key, also in operator mode, where none is used.
- `PUT` `{ "service": "OpenRouter" | "Groq", "key": string }` → 200 `KeysView`. The key is trimmed: 20 to 300 printable ASCII characters without spaces, else 400 `{ "error": "bad_request", "message": string }`. Operator mode: 409 `{ "error": "operator" }`. No master key: 503 `not_configured`. A service no configured reviewer uses: 400.
- `DELETE` `{ "service": ... }` → 200 `KeysView`; deleting a missing key is fine. It always works for an admin, in operator mode and without a master key too.
- Errors: 401 `signed_out`, 403 `no_github_account` or `cross_site`, 404 `not_found`, 503 `not_configured`, 502 `unavailable`; each with `error`, and `message` where a person needs one.

The key is not tried out when it is saved. A refused key shows up as "Reviewer unavailable" on the pull request.

## Screen: `/settings/{owner}/{repo}`
Shows which keys are saved, saves, replaces and deletes them. The key field is a password field, is cleared after saving, and is never prefilled. A needed key that is stored but doesn't open has to be saved again, and can be deleted; one that no reviewer needs can only be deleted. "The gate stays closed until you add…" names the needed services without a usable key. Says where the code goes, that these hosts may keep prompts, that only public repositories are reviewed, and that usage is on the person's own accounts.

## Acceptance
- AC-290: an unlisted installation never causes a request with an operator key or a Bedrock call, whatever is configured or missing.
- AC-291: with its own keys, a repository's requests carry only those keys; two repositories never see each other's.
- AC-292: with one key missing, nothing is sent, the gate is not green, and the review runs after the key is saved.
- AC-293: an unset `LIMPID_OPERATOR_INSTALLATIONS` lets nobody use the operator's keys; a bad value throws.
- AC-294: ciphertext moved to another repository, installation or service doesn't decrypt.
- AC-295: browsers can't read or write `repo_ai_keys` (database test).
- AC-296: only a live admin can read the state, save or delete; a writer can't; cross-site writes are refused.
- AC-297: no API reply, log line or error contains any part of a key. A reviewer's reply that contains any of the keys used for that repository whole, plain or JSON-escaped, is an invalid reply and isn't stored. **Not covered:** a reply that repeats only part of a key, or splits or re-encodes it. That can't be told reliably from other text, so it could be stored as a finding. A key only gets into a reply if it is in the change itself; keys are never put in a prompt.
- AC-298: the screen never shows a saved key and clears the field after saving.
- AC-299: a newly queued review is taken before any number of overdue jobs that wait for keys or that a saved key made due; among other jobs the one due first goes first.
- AC-300: after a refused key is replaced, the review runs, even if the job had given up; isolated GitHub errors while waiting for keys never end a job (five in a row do, until a key is saved or the pull request is reopened or changed); final answers stay final.
- AC-301: a pull request closed while its job waited, then reopened on the same revision, is reviewed.
- AC-302: a key saved while the job runs gets its own run after that one, never beside it, and within the daily budget.
- AC-303: every stored key can be seen and deleted, uninstalling the App deletes them all, and removing a repository from it deletes that one's.
