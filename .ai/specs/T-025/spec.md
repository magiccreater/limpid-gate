---
id: T-025
type: bug
title: Retry in minutes when only running reviews hold the review budget
risk: medium
status: in-review
---

# T-025 · Budget held by running reviews

## Why
Since T-020 a review reserves each model's full input window: about $0.386 for one chunk at list prices, though it settles near $0.003. Under the default $1 cap a third simultaneous review was refused and put off until 00:00 UTC the next day, with a message saying the budget was reached. It wasn't (finding 1 in Claude's review of #23).

## Acceptance criteria
- AC-001: Given a refused reservation while a review with a live lease holds the money, when the job is deferred, then it is due again in 2 minutes, uses no attempt, records that running reviews hold the budget, and can pass once they settle.
- AC-002: Given the money is held only by a run whose lease ended (it died), then the job waits for the next UTC day. Short retries would loop until midnight and add evidence rows each time.
- AC-003: Given the day's spend leaves no room, or an overage froze the day, then the job waits for the next UTC day, as before.
- AC-004: Given less than 2 minutes left in the UTC day, then the job is due at midnight.
- AC-005: Given both dead and running reviews hold money, then only what the running ones hold counts as freeing up. If that isn't enough, the job waits for the next UTC day.
- AC-006: Given midnight UTC passes while the reservation is being refused, then the job is due at the start of the new day, not a day later.

## Out of scope
- The default cap. A diff whose reservation exceeds the whole cap (three chunks at list prices) is still refused.
- Calling the drain on a schedule (T-023). A due job runs only when something calls the drain route.

## Rollout
Apply migration `20261227030000_review_budget_frees_soon.sql` before the code. It only adds a function.
