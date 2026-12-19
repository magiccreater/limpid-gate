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

## Requirements
- FR-001: The system MUST bind reviewed author records to the exact repository and revisions, ignoring untrusted hints.
- FR-002: The system MUST require two distinct non-author families on model-enabled production reconciles. Preserve failed and pending evidence.
- FR-003: The system MUST version the enforced author rule so previously recorded approvals cannot transfer.

- FR-004: The worker MUST scan unknown or underconfigured revisions without model dispatch.

## Acceptance criteria
- AC-091 (FR-001): Given a changed base, head or repository, when the gate evaluates the revision then no demo record is trusted and the deployed gate stays pending.
- AC-092 (FR-002): Given same-family aliases or the author's family, when the gate evaluates the revision then two passes cannot establish quorum.
- AC-093 (FR-002): Given two independent passing families with complete evidence, when the gate evaluates the revision then the trusted revision passes. A blocking result still fails.
- AC-094 (FR-003): Given a change in author trust, when the gate evaluates the revision then the policy hash changes. CI-only policies stay stable.

- AC-095 (FR-004): Given a missing author record or too few eligible families, when running the worker then it scans the diff and spends zero. With a quorum, only independent models receive the diff.

## Out of scope
No database migrations, live paid calls, demo PR, deployment, merge or policy file UI.

## Edge cases
Unknown author, forged family metadata, one reviewer, mixed aliases, changed base, unknown model, stale sign-off.

## Non-functional
Pure local policy lookup and evaluation. One fresh GitHub pull read before paid dispatch verifies repository identity and rejects an outdated lease.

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

## Verification
On 2026-12-18 the new tests reproduced the trust, family and policy-version failures before the change. The worker regression also demonstrated two unnecessary model dispatches using a fake client. After the fix all 195 default tests and 34 local Amplify integration tests passed. The new scenarios in src/lib/gate/author-quorum.test.ts cover AC-091–095. No deployed check was run.
