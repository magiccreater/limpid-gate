---
id: T-011
type: feature
title: Read-only PR dashboard
risk: high
status: in_review
---

## Why
A maintainer needs to know why a pull request is blocked, which checks apply to the current revision and how much the reviews cost.

## What
Replace the preview home page with a responsive, keyboard-accessible dashboard. Read only reviewed demo records for PRs 5 and 6 from a server component. Use a clearly identified sanitized recording when offline. Show human sign-off status without granting approval rights.

## Requirements
- FR-001: The server MUST restrict reads to the approved public demo and exclude private identifiers, free-form findings and arbitrary review text.
- FR-002: The page MUST distinguish available, empty and unavailable data and support refresh.
- FR-003: The dashboard MUST distinguish current and stale revisions, attempts and sign-offs.
- FR-004: The dashboard MUST compare reviewers and expose blocking counts, cost and CI or scan status.
- FR-005: The UI MUST support desktop and mobile navigation with no write actions.

## Acceptance criteria
- AC-111 (FR-001): Given unrelated or malformed rows, when projecting records then no private values appear in the result.
- AC-112 (FR-002): Given missing or unavailable storage, when opening the dashboard then the recording is visibly identified. Empty live results show a distinct empty state.
- AC-113 (FR-003): Given a new revision or attempt, when inspecting history then superseded evidence and old sign-offs are marked stale and cannot authorize the current revision.
- AC-114 (FR-004): Given two reviewers, when comparing their cards then both outcomes and costs are visible and the total matches evidence in microdollars.
- AC-115 (FR-005): Given desktop and mobile widths, when switching pull requests and views then content and keyboard controls remain accessible without sideways page scrolling.

## Non-functional
One bounded server-side query on access, no model or GitHub calls, no secrets in browser props. Use existing React, Next and CSS dependencies.

## Edge cases
Missing current revision, superseded attempt, unknown model, unavailable ledger, unrecorded sign-off, pending evidence, stale decision, multiple installations.

## Out of scope
T-012 replay controls, T-013 sign-in and sign-off writes, deployments and merging.

## Impact
Home page, styling and server-only read projection. No webhook, worker, schema or authorization changes.

## Dependencies and access
Existing Amplify backend client and local demo evidence. No new application dependencies.

## Rollback
Revert the dashboard commit to restore the landing page. No data migration.

## Reviewers
Gemini and Claude independently review the PR.
An additional one-time Nova Pro and Qwen source review was approved with a combined US$0.10 estimated limit and no retries.
