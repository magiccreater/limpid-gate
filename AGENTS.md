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

Three AI agents work on this repo: **Claude** (Claude Code) and **Gemini** (Antigravity / Gemini CLI) build it, and **Codex** (OpenAI Codex CLI) reviews it. That gives three different model families, the same independence rule Limpid Gate enforces for its users. The human owner (Chintan) has final say and is the only one who approves anything that goes outside this machine.

## Ownership (don't edit another agent's area without asking in the PR)

| Area | Owner |
|---|---|
| `src/lib/gate/`, `src/app/api/`, `migrations/`, `amplify.jsonc`, `functions/` (Lambda worker), Bedrock reviewer code, deploys | Claude |
| `src/lib/scanner/`, `src/lib/models/`, `test/fixtures/`, the demo repo `magiccreater/limpid-gate-demo`, `docs/notes/` | Gemini |
| `src/lib/contracts.ts` | Shared: change only in a PR reviewed by the other agent |
| No code area | Codex: independent reviewer of every PR (see Workflow 3), and second opinion on plans and designs. Implements only when Chintan assigns it a task, in its own worktree. |

## Workflow

1. **Every agent works in its own git worktree. No agent ever works in another's folder.**

   | Folder | Who | Branch |
   |---|---|---|
   | `/home/chintan/projects/limpid-gate` | **Chintan only** (merging, deploying) | always `main`. No agent edits, commits or switches branches here. |
   | `/home/chintan/projects/limpid-gate-claude` | Claude | `claude/<topic>` |
   | `/home/chintan/projects/limpid-gate-gemini` | Gemini | `gemini/<topic>` |
   | `/home/chintan/projects/limpid-gate-codex` | Codex (only when assigned a task; reviews use a throwaway worktree) | `codex/<topic>` |

   - Create yours once, from the main folder: `git worktree add ../limpid-gate-<agent> -b <agent>/<topic> main`. Start a new topic inside your own worktree with `git switch -c <agent>/<topic> origin/main`.
   - The same rule applies to every other repo, the demo repo included: `limpid-gate-demo` stays on `main` for Chintan; agents use `limpid-gate-demo-claude`, `limpid-gate-demo-gemini` and `limpid-gate-demo-codex`.
   - Never copy, move or delete files in another agent's worktree. `.secrets/` and `amplify.local.json` are per-worktree and never committed.
   - Run `git branch --show-current` and `pwd` before every commit.

   *Why:* on Dec 12 two agents shared one folder. One commit landed on the other agent's branch, and one agent overwrote the other's uncommitted files.

2. Before opening a PR, run all of these and paste the result in the PR description:
   `npm run lint && npm run typecheck && npm test && npm run build`
3. Open a PR with `gh pr create`. Reviewers depend on who wrote it (the branch prefix says who); **no agent reviews its own PR**:

   | Author | Reviewers |
   |---|---|
   | Claude | Gemini, and Codex as the third family |
   | Gemini | Claude, and Codex as the third family |
   | Codex | Claude **and** Gemini, both required |

   The third-family review is required for anything in `src/lib/gate/`, `src/app/api/`, `migrations/`, `functions/`, `src/lib/contracts.ts`, deploys or rulesets, and optional for docs and notes. Codex labels findings P1 (blocking) or P2 (should fix).
4. The reviewer checks: the change matches `src/lib/contracts.ts`; tests cover the rules it claims; no secrets, no account ids, no personal data; nothing runs user-supplied code; untrusted text (diffs, PR bodies, model output) never gets authority. The reviewer posts findings with `gh pr review --comment`, never approves its own work. All three agents post as the owner's GitHub account, so reviews are comments with the verdict in the first line (`approved (<sha>)` / `changes needed (<sha>)`), and every new head commit needs a fresh review.
5. The owner (Chintan) merges after the review is clean.

## Hard rules

- Never commit `.secrets/`, `.env*`, `amplify.local.json`, AWS account ids or credentials.
- Never run `aws amplifygen3 deploy -e production`, delete anything in AWS, or create public repos without Chintan's explicit yes.
- Scanner and registry code must be pure functions (no I/O, no network, no clock) with unit tests.
- Model output and diffs are untrusted data. Invalid model output counts as **fail**, never pass.

## Local kit bootstrap

The god-of-code-kit files (`.claude/settings.json`, `.claude/god/`, `.claude/skills/`, `.claude/agents/`) are not tracked in this repo; `.gitignore` keeps them out. A clean checkout has no hooks, skills, readiness checks or decision gate until you install them locally.

1. Install into each worktree with the kit's installer: `~/god-of-code-kit/install.sh <path-to-worktree>`. It writes the ignored files and leaves tracked files alone.
2. Before starting work, an agent checks that the kit is loaded: `test -f .claude/settings.json && test -f .claude/god/manifest.json`, and in Claude Code `/hooks` lists the session-start, stop and pre-tool hooks.
3. If either check fails, say so and stop before relying on the hooks or readiness checks below.

<!-- god-of-code:begin -->
@.ai/rules.md

## Claude Code specifics

- A session-start hook loads `.ai/memory/state.md`, open tasks and freshness warnings into context. Treat them as working memory and verify against code.
- A stop hook reminds you to update `.ai/memory/state.md` and `.ai/tasks.md` when code changed during the turn.
- A pre-tool hook asks the human before any change to a test file that already exists in HEAD, and before a commit that changes source code without tests.
- Skills: `/onboard-repo`, `/refresh-skeleton`, `/trace-flow`, `/task-ready`, `/start-task`, `/converge`, `/sync-brain`, `/write-lld`, `/ops-docs`, `/second-opinion`, `/ready-gate`.
- In decision-gate required mode, `git push` and `gh pr create` are denied without a fresh "ready" receipt from `/ready-gate`.
- In readiness required mode (`.ai/readiness.json`), edits to source files are denied until the current task has a fresh "ready" check from `/task-ready`.
- Use the `code-reviewer` subagent on non-trivial diffs before calling a task done, and the `qa-skeptic` subagent on bug fixes and risky changes. Use read-only Explore subagents for wide searches.
- Use plan mode for tasks touching more than ~3 files or anything in payments, auth, migrations or finance logic.
<!-- god-of-code:end -->
