---
id: T-021
type: bug
title: Reject interrupted reviews
risk: high
status: draft
---

# T-021 · Reject interrupted reviews

## Why
A merge decision must reflect a completed, grounded review of the exact change.

## Steps to reproduce
1. Load the reviewer on the PR #22 branch and the demo fixtures.
2. Return valid pass JSON and usage with max_tokens from the fake Converse client.
3. Inspect review status and metered usage.

## Expected
Only end_turn may supply a verdict. Keep the provider usage.

## Actual
The adapter drops the stop reason and records pass.

## Environment
Vitest with the Bedrock Converse adapter on 5b3d949.

## Evidence
PR #22 review and preview demo PR #6 ledger at 1f1d424.

## Impact
Review worker, evidence ledger and merge eligibility on every configured project.

## Acceptance criteria
- AC-001: Given valid pass JSON with max_tokens, when parsed then the review errors with measured usage.
- AC-002: Given a missing, filtered or unknown stop reason, when reviewed then no pass is possible.
- AC-003: Given a normal end_turn response, when parsed then a valid pass remains usable.

## Dependencies and access
Fake Converse client, existing scanner, demo diffs. No live writes.

## Rollback
Pause review dispatch and revert the worker change. Require fresh evidence before re-enabling the gate.

## Reviewers
Claude and Gemini on the exact head.
