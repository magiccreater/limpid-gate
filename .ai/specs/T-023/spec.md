---
id: T-023
type: feature
title: Recover from failed webhooks and stalled jobs
risk: medium
status: in-review
---

# T-023 · Recovery and release evidence

## Why
GitHub never resends a failed webhook, and the drain only ran when a webhook started it. A lost event or a deferred review could leave a pull request waiting until someone pushed again.

## Acceptance criteria
- AC-001: Given a delivery whose attempts all failed (including no answer), then GitHub is asked to resend its latest attempt.
- AC-002: Given any attempt succeeded, then the delivery is left alone.
- AC-003: Given repeated failures, then the wait doubles from 2 minutes, and after 5 attempts the delivery is reported as exhausted.
- AC-004: Given GitHub refuses one redelivery, then the others are still requested. One run asks for at most 10.
- AC-005: Given delivery ids larger than JavaScript's safe integers, or several pages, then ids stay exact, and unread pages are reported as incomplete.
- AC-006: Given a review job runs, then one structured event records its outcome, attempts, duration and error, and never the diff.
- AC-007: Given an open PR with no pending job and none finished for an hour, then the schedule queues it, longest unchecked first, at most 5 per run. The re-check applies the rules in force now.
- AC-008: Given GitHub shows the PR closed, then it is no longer re-checked, until it is reopened.

## Not verified yet
- Against the deployed app: needs AWS sign-in, the secret and variable on the repository, and Bedrock access for reviews.
- Preview security check.
