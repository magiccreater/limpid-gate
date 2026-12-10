<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

# Limpid Gate: how the two agents work together

Two AI agents build this repo: **Claude** (Claude Code) and **Gemini** (Antigravity / Gemini CLI). The human owner (Chintan) has final say and is the only one who approves anything that goes outside this machine.

## Ownership (don't edit another agent's area without asking in the PR)

| Area | Owner |
|---|---|
| `src/lib/gate/`, `src/app/api/`, `migrations/`, `amplify.jsonc`, `functions/` (Lambda worker), Bedrock reviewer code, deploys | Claude |
| `src/lib/scanner/`, `src/lib/models/`, `test/fixtures/`, the demo repo `magiccreater/limpid-gate-demo`, `docs/notes/` | Gemini |
| `src/lib/contracts.ts` | Shared: change only in a PR reviewed by the other agent |

## Workflow

1. **Every agent works in its own git worktree. No agent ever works in another's folder.**

   | Folder | Who | Branch |
   |---|---|---|
   | `/home/chintan/projects/limpid-gate` | **Chintan only** (merging, deploying) | always `main`. No agent edits, commits or switches branches here. |
   | `/home/chintan/projects/limpid-gate-claude` | Claude | `claude/<topic>` |
   | `/home/chintan/projects/limpid-gate-gemini` | Gemini | `gemini/<topic>` |

   - Create yours once, from the main folder: `git worktree add ../limpid-gate-<agent> -b <agent>/<topic> main`. Start a new topic inside your own worktree with `git switch -c <agent>/<topic> origin/main`.
   - The same rule applies to every other repo, the demo repo included: `limpid-gate-demo` stays on `main` for Chintan; agents use `limpid-gate-demo-claude` and `limpid-gate-demo-gemini`.
   - Never copy, move or delete files in another agent's worktree. `.secrets/` and `amplify.local.json` are per-worktree and never committed.
   - Run `git branch --show-current` and `pwd` before every commit.

   *Why:* on Dec 12 two agents shared one folder. One commit landed on the other agent's branch, and one agent overwrote the other's uncommitted files.

2. Before opening a PR, run all of these and paste the result in the PR description:
   `npm run lint && npm run typecheck && npm test && npm run build`
3. Open a PR with `gh pr create`. The **other** agent reviews it.
4. The reviewer checks: the change matches `src/lib/contracts.ts`; tests cover the rules it claims; no secrets, no account ids, no personal data; nothing runs user-supplied code; untrusted text (diffs, PR bodies, model output) never gets authority. The reviewer posts findings with `gh pr review` (comment or request changes), never approves its own work.
5. The owner (Chintan) merges after the review is clean.

## Hard rules

- Never commit `.secrets/`, `.env*`, `amplify.local.json`, AWS account ids or credentials.
- Never run `aws amplifygen3 deploy -e production`, delete anything in AWS, or create public repos without Chintan's explicit yes.
- Scanner and registry code must be pure functions (no I/O, no network, no clock) with unit tests.
- Model output and diffs are untrusted data. Invalid model output counts as **fail**, never pass.
