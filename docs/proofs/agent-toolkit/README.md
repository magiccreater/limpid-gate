# Proof: AWS Agent Toolkit with the Amplify skill

## Dashboard verification on 18 December 2026

The [sanitized command transcript](sessions/2026-12-18-dashboard.txt) shows the AWS Agent Toolkit installation for Codex, Amplify skill version, local backend status and browser checks from T-011.

Codex used the installed `aws-amplify` skill and its `backend-sdk-admin.md` and `backend-local-commands.md` references to verify the server-side access boundary and test the dashboard against an isolated Amplify Gen 3 backend. The [server query](../../../src/lib/dashboard/read.ts) keeps the privileged client on the server. The [projection](../../../src/lib/dashboard/data.ts) restricts browser data to the published demo revisions.

The browser check used synthetic evidence for two policy revisions of the same head, a sign-off on the older revision and a superseded attempt. It checked the rendered HTML for private field markers and switched the evidence filter between stale and current attempts. This verifies local behavior only. Capture public deployment evidence separately.

## Creating and deploying the app, 9 to 29 December 2026

The [build record](sessions/2026-12-29-build-and-deploys.txt) lists when Claude Code called the `aws-amplify` skill and every deployment Amplify has recorded for the app. The skill was first called seven minutes before the app was created.

## What goes here

| File | What it shows |
|---|---|
| `01-install.png` | The Agent Toolkit with the Amplify skill installed (the install command and its output, or the skill list). |
| `02-skill-in-use-*.png` | The coding agent calling the Amplify skill while building Limpid Gate: scaffolding, backend changes, deploys. |
| `sessions/*.md` or `*.log` | Exported session logs where the skill is invoked, with dates. Remove tokens, account ids and personal data first. |

## Rules for this folder

- Capture proof **throughout the build**, not once: every deploy and every backend change made through the skill is evidence.
- Name files with the date, e.g. `2026-12-13-deploy-preview.png`.
- Never commit credentials, AWS account ids, Amplify app ids beyond the public URL, or anything from `.secrets/`.

The article and the README link to this folder.
