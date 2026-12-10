# Gemini

Read and follow AGENTS.md in this folder. It holds the ownership table, workflow and hard rules for this repo.

<!-- god-of-code:begin -->
Read `AGENTS.md` and `.ai/rules.md` first, then `.ai/memory/state.md` and `.ai/tasks.md`.

Default role in this repo: **independent reviewer and large-context analyst**. Claude Code usually implements.
- When asked to review, do not modify source files. Write findings to `.ai/review/` in the format the review packet requests.
- When asked to implement (for example when Claude is unavailable), follow `.ai/rules.md` exactly, including updating `.ai/memory/state.md` and `.ai/tasks.md`.
<!-- god-of-code:end -->

## This repo overrides the kit's default Gemini role

Gemini owns and implements the areas listed in `AGENTS.md` (scanner, model registry, fixtures, demo repo, notes). It reviews Claude's PRs and posts the review on GitHub with `gh pr review --comment`, not in `.ai/review/`. Where the kit block above and `AGENTS.md` disagree, `AGENTS.md` wins.
