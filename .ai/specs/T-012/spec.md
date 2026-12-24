---
id: T-012
type: feature
title: Per-visitor review replay
risk: high
status: in_review
---

## Why
A judge needs to see why old approvals cannot release new code without installing an app or using a paid model.

## What
Replay the sanitized PR #5 failure and then offer an explicitly illustrative fix, review, sign-off, revision change and recovery in the dashboard.

## Requirements
- FR-001: The replay MUST separate the real recording from the simulation.
- FR-002: A head or base change MUST invalidate checks, reviewer quorum and human sign-off.
- FR-003: Replay MUST stay isolated to a visitor with a zero spend limit and no writes.
- FR-004: The UI MUST support keyboard controls, mobile, reset and exit.

## Acceptance criteria
- AC-121 (FR-001): Given the recorded #5 failure, when replay starts then show both recorded verdicts and no invented sign-off. Label every synthetic step.
- AC-122 (FR-002): Given a green decision, when head or base changes then old results become stale. Fresh checks and two independent model families still require new sign-off before passing.
- AC-123 (FR-003): Given two visitors, when one advances then the other remains unchanged. No network, persistent storage, GitHub writes or Bedrock spend.
- AC-124 (FR-004): Given any stage, when resetting or exiting then return safely. Test keyboard and narrow widths.

## Non-functional
No auto-play, timers or dependency changes. Keep all steps readable at 320px.

## Must not change
Gate rules, live ledger, historical records, sign-off endpoints and workers.

## Edge cases
Empty ledger, unavailable ledger, repeated clicks, changes to base alone and reset after signing.

## Out of scope
Real sign-offs, deployment, merging and paid model calls.

## Impact
Local replay UI and deterministic tests.

## Dependencies
Existing client dashboard, recorded checks and pure gate evaluator.

## Rollback
Revert T-012 to restore T-011.

## Reviewers
Gemini Neon Medium and Codex subagent QA. Claude remains pending for merge.

## Interaction and verification
The owner approved implementation on 2026-12-18. Review of the code is separate.
Start from the bundled PR #5 checks regardless of ledger availability. Simulate a fix, require explicit sign-off, change only the head or only the base, then repeat checks and sign-off. Use the shared gate evaluator. Each action advances one stage. Focus the next heading after a change so holding Enter cannot sign off. Tab to controls and use Enter or Space. Exit returns to Pull requests. Test two browser contexts with network interception after loading, check storage and reset, and verify no request on replay actions.
