---
id: T-022
type: bug
title: Ground findings in current changes
risk: high
status: draft
---

# T-022 · Ground findings in current changes

## Why
A merge decision must reflect a completed, grounded review of the exact change.

## Steps to reproduce
1. Load the reviewer on the PR #22 branch and the demo fixtures.
2. Replay the recorded demo #6 findings on the full v3 pull request diff. Compare v2 to v3.
3. Inspect review status and metered usage.

## Expected
Ask for concrete evidence and reject unsupported locations without treating invalid reports as approvals.

## Actual
Qwen alleged an injection without a location. Nova speculated about fallback credentials absent from the code.

## Environment
Vitest with the Bedrock Converse adapter on 5b3d949.

## Evidence
PR #22 review and preview demo PR #6 ledger at 1f1d424.

## Impact
Review worker, evidence ledger and merge eligibility on every configured project.

## Acceptance criteria
- AC-001: Given a blocking allegation with no current changed line, when reviewed then report an error and preserve usage.
- AC-002: Given a clean env lookup and no injection text, when prompting then distinguish possible future misuse from an observed flaw.
- AC-003: Given demo v2 credentials and injection, when scanned then the deterministic block survives even if reviewers pass.

## Dependencies and access
Fake Converse client, existing scanner, demo diffs. No live writes.

## Rollback
Pause review dispatch and revert the worker change. Require fresh evidence before re-enabling the gate.

## Reviewers
Claude and Gemini on the exact head.

## Validation on 2026-12-18

A single four-call local experiment on the public main-to-head diffs before the deletion-side prompt change produced these results. No preview data was written. The SDK warned of multiple profiles. Actual billing attribution is unconfirmed.

| PR | Nova Pro | Qwen3 Coder | Scanner |
| --- | --- | --- | --- |
| #5 at d5ac598 | fail | fail | blocking AWS example key |
| #6 at 1f1d424 | pass | fail | clean |

Estimated total USD 0.006823 at configured rates. Qwen cited the environment lookup and tax validation. Independently, passing NaN to formatInvoiceTotal returns USD NaN. No proof of credential disclosure was established. Coordinate checks verify the cited lines exist, not whether the claim is true. Never discard a dissenting verdict to obtain a pass.
