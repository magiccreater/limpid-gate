---
id: T-009
type: feature
title: Two independent families on a trusted revision
risk: high
status: draft
---

## Why
Current deployments count a reviewer from the author family toward the quorum. Self-reported trailers cannot establish independence.

## What
Resolve an exact GitHub repository ID, protected base SHA and head SHA against reviewed server-owned records. Bind trust to the effective policy version. Count distinct families from configured model IDs. Surface missing trust to the operator.

## Functional requirements
- FR-001: The system MUST Bind reviewed author records to the exact repository and revisions, ignoring untrusted hints.
- FR-002: The system MUST Require two distinct non-author families on model-enabled production reconciles. Preserve failed and pending evidence.
- FR-003: The system MUST Version the enforced author rule so previously recorded approvals cannot transfer.

## Acceptance criteria
- AC-091 (FR-001): Given a changed base, when the gate evaluates the revision then head or repository, no demo record is trusted and the deployed gate stays pending.
- AC-092 (FR-002): Given same-family aliases or the author's family, when the gate evaluates the revision then two passes cannot establish quorum.
- AC-093 (FR-002): Given two independent passing families with complete evidence, when the gate evaluates the revision then the trusted revision passes. A blocking result still fails.
- AC-094 (FR-003): Given a change in author trust, when the gate evaluates the revision then the policy hash changes. CI-only policies stay stable.

## Out of scope
No database migrations, live paid calls, demo PR, deployment, merge or policy file UI.

## Edge cases
Unknown author, forged family metadata, one reviewer, mixed aliases, changed base, unknown model, stale sign-off.

## Non-functional needs
Pure local lookup and evaluation without additional GitHub or model requests.

## Must not change
Keep scanner and CI failures blocking. Keep existing tests intact.

## Dependencies and access
PR #23, registry, verified demo commits and local Vitest.

## Impact
Gate policy, ledger reconciliation and webhook job runner. No public mutation endpoint.

## Rollback
Keep the check pending and revert this deployment after review. Require fresh evidence before restoring service.

## Reviewers
Claude and Gemini independently.
