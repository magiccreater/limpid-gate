---
id: T-006
type: feature
title: Webhook dedupe and reconcile jobs
risk: high            # low | normal | high (payments, auth, money, migrations, concurrency)
status: draft
---

# T-006 · Webhook dedupe and reconcile jobs

## Why
The spike handles every webhook statelessly. If GitHub's API fails mid-handler, the delivery returns 500 and nothing retries it; the gate is repaired only when some later event happens to arrive (PR #4, "remaining by design"). The same delivery can also be processed twice. Plan rule 6 ("Database decision ≠ GitHub publish") requires the delivery to be recorded before we reply, and publishing to go through an outbox with retries that never lets an older verdict overwrite a newer one. Adversarial test 11: the same webhook delivered twice is processed only once.

## What
**Revised 2026-12-10 after the code-reviewer's first pass:** the first design queued *verdicts* in a `publish_outbox`. A delayed retry could then replay an older verdict for the same head over a newer one and reopen the gate. The queue now holds **reconcile jobs**: "reconcile PR #n". Running a job reads GitHub's current state and decides then, so no stored verdict can go stale, and running a job twice is harmless.
- **Migrations 3 and 4** (`migrations/`): `webhook_deliveries` gains `status` (`received` → `processed` | `failed`), `attempts`, `last_error` and `processed_at`. `reconcile_jobs` (server-only, RLS on, no grants) holds at most one pending job per PR. Two SQL helpers, callable by `service_role` only: `limpid_claim_delivery` (atomic insert-or-increment) and `limpid_enqueue_reconcile` (reuse the PR's pending job, made due now). Migration 3's `publish_outbox` was never deployed; migration 4 drops it.
- **`src/lib/ledger/store.ts`:** `LedgerStore` (claim and finish a delivery, enqueue, lease due jobs by compare-and-set, finish a job only while holding its lease), with Postgres and in-memory implementations.
- **`src/lib/gate/jobs.ts`:** runs leased jobs within a time budget. A failed run retries with 5/10/20/40 s backoff, and the job is dead after 5 attempts.
- **Webhook (`src/lib/github/webhook-handler.ts`):** verify → claim the delivery (a processed one is a duplicate) → queue one job per affected PR → run just those jobs → `processed` if all are done, otherwise `failed` and 500, so GitHub's redelivery can repair it while the job also retries.
- **`POST /api/internal/jobs/drain`**, guarded by `LIMPID_DRAIN_SECRET` (at least 32 characters, constant-time compare), runs due jobs for a scheduled retry.
- GitHub errors are reduced to the status and GitHub's own `message`, so response bodies never reach job errors or logs.

## Out of scope
- The ledger evaluator: writing revisions, evidence and gate_decisions (T-007). The verdict still comes from GitHub's current check runs, as in the spike.
- Scheduling the drain endpoint (a cron or EventBridge rule) and the job that lists GitHub's failed deliveries and asks for redelivery. That becomes a follow-up task once a scheduler is chosen.
- Deploying to preview (after review, with Chintan's go-ahead).

## Requirements
- FR-001: The route MUST record the delivery (`delivery_id`, event) in the database after verifying the signature and before calling GitHub or replying 2xx.
- FR-002: A delivery whose status is `processed` MUST be answered 200 with `duplicate: true`, and MUST NOT call GitHub or enqueue anything.
- FR-003: A delivery whose status is `received` or `failed` MUST be processed again, incrementing `attempts`.
- FR-004: When processing throws, the delivery MUST be marked `failed` with the error message, and the route MUST answer 500.
- FR-005: Every affected PR MUST get a durable reconcile job before GitHub is called; at most one pending job per PR.
- FR-006: A job MUST decide from GitHub's state at run time, so an older verdict can never be published over a newer one, for the same head or a newer one.
- FR-007: A failed run MUST be retried with exponential backoff, at most 5 attempts, then marked `dead` with the last error. A runner whose lease expired MUST NOT record its outcome; a run MUST stop taking jobs when its time budget is spent.
- FR-008: `reconcile_jobs`, `webhook_deliveries` and the two helper functions MUST NOT be readable, writable or callable by `anon` or `authenticated`.
- FR-009: The drain endpoint MUST refuse requests without the correct shared secret (constant-time compare), and MUST NOT accept a secret shorter than 32 characters.
- FR-010: A leased job MUST stay with its holder until the lease ends: enqueueing never shortens a lease, and only the lease token's holder records an outcome. An event that arrives during a run MUST cause another run after it, so `done` always means a run that started after every enqueue of the job. (Codex review of PR #10, 2026-12-12)
- FR-011: A job's run MUST end by its hard deadline: the run's budget, or 15 s before its lease ends, whichever comes first. At that deadline its GitHub calls MUST be aborted, the runner MUST stop waiting for it, and it MUST NOT start a publish afterwards, so a stalled worker can't publish after its lease passed to another worker or hold a webhook past its budget. Every GitHub call MUST also time out on its own after 5 s. (Codex review of PR #10, 2026-12-13)
- FR-012: The webhook MUST answer within 8 s of the request's arrival whatever hangs. One deadline bounds every await (body, delivery claim, PR discovery including its installation-token and commit-to-PR calls, enqueue, job runs), GitHub calls get its signal and are cancelled at it, and the last 1 s is kept for recording the delivery's outcome. Work cut off answers 500. (Codex review of PR #10, 2026-12-13)

## Acceptance criteria
- AC-001 (FR-001, FR-002): Given a valid signed `pull_request` delivery, when it is posted twice with the same delivery id, then the second answer is 200 `duplicate`, GitHub is called only during the first, and one outbox row exists. (Adversarial test 11.)
- AC-002 (FR-003, FR-004): Given a delivery whose processing throws (GitHub 502), then the answer is 500 and the delivery is `failed` with the error; when the same delivery id is posted again and GitHub now works, then it is processed and marked `processed` with `attempts = 2`.
- AC-003 (FR-005): Given a delivery for PR #1, when it is handled, then the first recorded step is enqueueing PR #1's job (before any GitHub call); and when two deliveries for PR #1 both fail, then exactly 1 pending job exists for it.
- AC-004 (FR-006): Given a `pass` whose publish failed and then a trusted check failing on the same head, when the later webhook and any retry run, then only `fail` is ever published and the gate ends `fail`.
- AC-005 (FR-007): Given a job whose run always fails, when runs happen past each `next_attempt_at`, then it is retried after 5, 10, 20 and 40 s and is `dead` after the 5th failure.
- AC-006 (FR-008): Given the migrations on the local stack, when a signed-in user or `anon` reads or writes `reconcile_jobs` or `webhook_deliveries`, or calls any of the four helpers, then each request is refused with `42501`.
- AC-007 (FR-009): Given the drain endpoint, when called with no secret, a wrong secret, or while the configured secret is under 32 characters, then it answers 401 or 503 and drains nothing; with the right secret it drains due rows.
- AC-008 (FR-001..FR-007): Given the local stack, when a signed delivery is passed twice to the real handler backed by the Postgres store (GitHub faked), then `webhook_deliveries` and `reconcile_jobs` hold exactly the rows AC-001 expects.
- AC-009 (FR-010): Given worker A held inside reconcile, when another delivery enqueues the same PR, then worker B (direct or drain) can't take the job; when A finishes, the job is pending and due again, and the next run publishes the current verdict. A delivery whose job another worker holds answers 200 only after a run that started after it. (test_ac_009 and the held-worker delivery test; on Postgres, the live-lease rerun test.)
- AC-010 (FR-011): Given worker A stalled in a GitHub call past its deadline, when the runner records a retry, the lease expires and worker B publishes, then A, released with a stale view, never reaches the publisher and B's verdict stands. A stalled call can't hold the webhook past 8 s, and its signal is aborted. (test_ac_010, the passed-deadline test, the stalled-webhook test, and the GitHub client's signal tests.)
- AC-011 (FR-012): A signed `check_run` with an empty PR list whose commit-to-PR lookup hangs, an installation-token fetch that hangs, and a delivery claim that never returns each answer 500 by the 8 s mark; the hung GitHub calls' signals are aborted and the delivery is recorded failed. (The three tests under "the whole request answers within its 8 s budget".)

## Edge cases
- Concurrent duplicates: two requests with the same delivery id race. The primary key lets only one insert win; the other sees `received` and reprocesses. That's safe, because reconcile and the publisher's head check are idempotent; at worst GitHub gets one redundant identical check run.
- A delivery with no `X-GitHub-Delivery` header is refused with 400 (GitHub always sends one).
- Ignored events (other actions, untrusted checks) are still recorded and marked `processed`, so a redelivery is a cheap duplicate.
- Concurrent jobs for one PR (a webhook and the drain): both reconcile against GitHub's current state; reconcile's re-read converges, and at worst GitHub gets one redundant, correct check run.
- The drain must not run two sends of the same row at once: a row is taken with `status = 'pending' and next_attempt_at <= now()` and updated to the next attempt time before sending (a lease), so a parallel drain skips it.

## Non-functional
- Latency: the webhook still answers within GitHub's 10 s limit; T-004's push-to-pending timing should not get worse by more than about 1 s (re-measure with `scripts/t004/prove-enforcement.mjs`).
- Security: the drain secret lives in Amplify secrets only; jobs hold no tokens (an installation token is minted per run); GitHub error bodies are reduced to status and message.

## Dependencies and access
- `@aws-sdk/credential-providers` for `fromNodeProviderChain()`, so deployed server code signs as `service_role` (the Amplify docs' documented pattern). New dependency: needs Chintan's yes.
- The local stack (running) and T-005's tables (PR #9).

## Rollback
- Code: revert the route change; the spike's direct-publish path comes back.
- Schema: no down migrations. A new migration drops `reconcile_jobs`, the two helper functions and the added `webhook_deliveries` columns. None holds anything that must be kept: deliveries are an idempotency log, and jobs are transient.

## Reviewers
- Codex (required: API, migrations) and Gemini.

## Open questions
- none

## Answers
- 2026-12-10 · Plan rule 6 (enforcement rules) asks for an outbox; the reconcile-job queue meets it without storing verdicts; GitHub's redelivery keeps the delivery id, so dedupe uses a status, not existence alone.

## Tasks
- [x] 1. Migrations 3 and 4: delivery status columns; `reconcile_jobs` (replacing migration 3's `publish_outbox`), helpers, RLS, no grants.
- [x] 2. `LedgerStore` interface, in-memory and Postgres implementations.
- [x] 3. Route: claim delivery, process, finish; reconcile enqueues; drain with head check, backoff, lease.
- [x] 4. Drain endpoint with shared-secret guard.
- [x] 5. Unit tests (AC-001..AC-005, AC-007) with the in-memory store and a fake GitHub; local-stack tests (AC-006, AC-008).
- [ ] 6. Lint, typecheck, tests, build; code-reviewer; PR.

## Convergence
Converged 2026-12-10 (Claude) after the redesign.
- AC-001–AC-005 and AC-007 (both the pure check and the route refusing before it builds any dependency): `src/lib/github/webhook-handler.test.ts`, 16 tests. AC-006 and AC-008: `src/lib/ledger/jobs.integration.test.ts` on the local stack. Also covered there: five concurrent claims get attempts 1–5; one pending job per PR; backoff in Postgres; an expired lease can't record; a racing pair of runners leases a job once.
- code-reviewer findings addressed: stale same-head verdict (high, design change); a deferred publish left the delivery processed (now failed/500 plus a queued job); the per-request backlog drain (now only the request's own jobs, with a time budget); finish without a lease check; non-atomic attempts; a failure overwriting processed; unlogged ledger errors; raw GitHub bodies in errors. Not applicable after the redesign: the 64-character SHA in the outbox (no SHA is stored).
- Mutation check: ignoring unfinished jobs, dropping the lease check, and dropping the time budget each fail the matching tests. Removing the publish guard in `reconcileGate` fails test_ac_010 and the passed-deadline test. Removing the request bounds on the claim and PR discovery fails all three AC-011 tests.
- Re-review at 049caad: approve-with-fixes (2 low), both fixed. (1) A burst of deliveries for one PR no longer answers false 500s: a delivery whose job another run holds waits, within its budget, for that job to be `done`. That is safe because enqueueing resets any older lease, so "done" means a run that started after the event. (2) The webhook's 8 s budget counts from the request's arrival. Tests: a burst in memory and on Postgres (all 200, one job, done), lease reset by enqueue, budget from arrival; removing the wait fails the burst test. Not done: abort signals on GitHub fetches. A job that starts near the deadline can still run up to 3 reconcile rounds.
- Still open: scheduling the drain endpoint, and redelivering GitHub's failed deliveries. Both are follow-ups, needed before relying on retries in production.
- Codex review of PR #10 at 8a04dc4 (P1, live lease cleared by enqueue), fixed 2026-12-12: leases are a token plus `lease_until`, separate from `next_attempt_at`; enqueue during a lease sets `rerun`; take, finish and enqueue are SQL functions. AC-009 unit tests and the Postgres live-lease test pass; mutating the lease check or the rerun flag turns both unit tests red. Local stack: 19/19 integration tests, `db lint --level error` empty.
