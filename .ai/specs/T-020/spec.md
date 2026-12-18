---
id: T-020
type: bug
title: Contain reviewer spend and preserve actual charges
risk: high
status: draft
---

# T-020 · Reviewer budget enforcement

## Why
Repository owners rely on the daily review cap. An underestimated request can currently overspend without signalling the breach.

## Steps to reproduce
1. Apply the migrations from PR #21 to an isolated PostgreSQL test database and lease a review job.
2. Reserve USD 0.90 under a USD 1.00 installation cap for the UTC day.
3. Settle USD 1.10 with that reservation and inspect the ledger and return value.

## Expected
The worker bounds charges before sending. If a provider unexpectedly reports more, record the actual charge once, expose the overage and stop further dispatch for the affected installation and day.

## Actual
Settlement returns true as for a normal completion and spend becomes USD 1.10. A smaller overage below the cap leaves room for additional sends.

## Environment
Local PostgreSQL 16 and the TypeScript review worker on 6dc6957, with the deployed adapter on 5b3d949.

## Evidence
PR #21 independent review on 6dc6957, migrations/20261214025000_review_budget_hard_cap.sql lines 71–94 and src/lib/review/jobs.ts lines 126–169.

## Impact
Each installation with metered reviews is affected when input usage exceeds the fixed framing allowance. The workers, ledger store, reservation and settlement functions share this boundary.

## Acceptance criteria
- AC-001: Given a configured model and request, when the worker dispatches, then a model-specific input bound and capped output are covered by a reservation. Refuse dispatch when the bound cannot be established.
- AC-002: Given a leased reservation, when settled exactly and then replayed, then only the first settlement records a charge and the reserved balance is released once.
- AC-003: Given a charge above the reservation, when settled, then the ledger preserves actual spend and flags the overage. Further reservations for that installation and UTC day fail even with remaining headroom.
- AC-004: Given an overage, when another installation or the next UTC day reserves within budget, then the reservation succeeds.
- AC-005: Given concurrent workers or an abandoned reservation, when jobs retry, then accounting remains conservative and duplicate charges are prevented.

## Dependencies and access
PR #21 and #22, disposable PostgreSQL, Vitest and mock Bedrock. Proposed additive migration subject to owner approval. No production credentials needed.

## Rollback
Pause review dispatch, keep all recorded costs and locks, and revert the worker only after validating compatibility. Use a forward correction for database functions. Never delete spend history.

## Reviewers
Claude and Gemini independently review the exact head before Chintan decides whether to merge.

## Tasks
- [x] Reproduce unexpected settlement and add isolated regression tests.
- [x] Verify provider bounds and implement guarded dispatch and atomic settlement.
- [x] Exercise retry, concurrency, rollover and accounting. Run lint, typecheck, tests and build.

## Convergence
PostgreSQL 16 and Vitest regressions pass. Bedrock rejected CountTokens for both preview models. Reserve their published full context windows and capped output. Record any unexpected charge and freeze new reservations. Calls already in flight may still complete. Independent review pending.
