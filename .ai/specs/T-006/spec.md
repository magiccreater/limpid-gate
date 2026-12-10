---
id: T-006
type: feature
title: Webhook dedupe and GitHub publish outbox
risk: high            # low | normal | high (payments, auth, money, migrations, concurrency)
status: draft
---

# T-006 · Webhook dedupe and GitHub publish outbox

## Why
The spike handles every webhook statelessly. If GitHub's API fails mid-handler, the delivery returns 500 and nothing retries it; the gate is repaired only when some later event happens to arrive (PR #4, "remaining by design"). The same delivery can also be processed twice. Plan rule 6 ("Database decision ≠ GitHub publish") requires the delivery to be recorded before we reply, and publishing to go through an outbox with retries that never lets an older verdict overwrite a newer one. Adversarial test 11: the same webhook delivered twice is processed only once.

## What
- **Migration 3** (`migrations/`): `webhook_deliveries` gains `status` (`received` → `processed` | `failed`), `attempts`, `last_error` and `processed_at`. A new server-only `publish_outbox` table holds one row per check run to publish: GitHub installation id, repo, PR number, head SHA, the verdict (`pending`/`pass`/`fail`, title, summary), `status` (`pending` → `sent` | `superseded` | `dead`), `attempts`, `next_attempt_at`, `last_error`. RLS on, no grants to `anon` or `authenticated`.
- **`src/lib/ledger/store.ts`:** a small `LedgerStore` interface (claim a delivery, finish it, enqueue a publish, take due rows, mark them) with a Postgres implementation over a `service_role` client and an in-memory one for unit tests.
- **Webhook route:** after the signature check, **claim the delivery** in the database before any other work. A delivery already `processed` returns 200 `duplicate` and does nothing. A `received` or `failed` one (a crash, or GitHub's redelivery, which reuses the delivery id) is processed again; reconciling is idempotent. On success it is marked `processed`; on error `failed` with the error, and the route answers 500.
- **Publishing goes through the outbox:** `reconcileGate` enqueues the verdict instead of calling GitHub, then the route drains due rows. Before sending, the publisher re-reads the PR's current head on GitHub; a row whose head is no longer current is marked `superseded` and never sent. A failed send is retried with backoff (up to 5 attempts, then `dead`).
- **A drain endpoint** (`POST /api/internal/outbox/drain`, guarded by a shared secret) so a scheduled job can retry rows that a crashed request left behind.

## Out of scope
- The ledger evaluator: writing revisions, evidence and gate_decisions (T-007). The verdict still comes from GitHub's current check runs, as in the spike.
- Scheduling the drain endpoint (a cron or EventBridge rule) and the job that lists GitHub's failed deliveries and asks for redelivery. That becomes a follow-up task once a scheduler is chosen.
- Deploying to preview (after review, with Chintan's go-ahead).

## Requirements
- FR-001: The route MUST record the delivery (`delivery_id`, event) in the database after verifying the signature and before calling GitHub or replying 2xx.
- FR-002: A delivery whose status is `processed` MUST be answered 200 with `duplicate: true`, and MUST NOT call GitHub or enqueue anything.
- FR-003: A delivery whose status is `received` or `failed` MUST be processed again, incrementing `attempts`.
- FR-004: When processing throws, the delivery MUST be marked `failed` with the error message, and the route MUST answer 500.
- FR-005: The gate MUST publish only through `publish_outbox`; `reconcileGate` MUST NOT call GitHub's check-run API directly.
- FR-006: Before sending a row, the publisher MUST compare its head SHA with the PR's current head on GitHub. A row for an older head MUST be marked `superseded` and never sent.
- FR-007: A failed send MUST be retried with exponential backoff, at most 5 attempts, then marked `dead` with the last error.
- FR-008: `publish_outbox` and `webhook_deliveries` MUST NOT be readable or writable by `anon` or `authenticated`.
- FR-009: The drain endpoint MUST refuse requests without the correct shared secret (constant-time compare), and MUST NOT accept a secret shorter than 32 characters.

## Acceptance criteria
- AC-001 (FR-001, FR-002): Given a valid signed `pull_request` delivery, when it is posted twice with the same delivery id, then the second answer is 200 `duplicate`, GitHub is called only during the first, and one outbox row exists. (Adversarial test 11.)
- AC-002 (FR-003, FR-004): Given a delivery whose processing throws (GitHub 502), then the answer is 500 and the delivery is `failed` with the error; when the same delivery id is posted again and GitHub now works, then it is processed and marked `processed` with `attempts = 2`.
- AC-003 (FR-005): Given a reconcile that decides `pass`, then an outbox row is enqueued and no check run is created until the drain sends it.
- AC-004 (FR-006): Given an outbox row for head A while the PR's head is now B, when the drain runs, then the row is `superseded` and nothing is sent for A.
- AC-005 (FR-007): Given GitHub failing every publish, when the drain runs repeatedly past each `next_attempt_at`, then the row is retried with growing delays and is `dead` after the 5th failure.
- AC-006 (FR-008): Given the migration on the local stack, when a member or `anon` reads or writes `publish_outbox` or `webhook_deliveries` through the Data API, then each request is refused with `42501`.
- AC-007 (FR-009): Given the drain endpoint, when called with no secret, a wrong secret, or while the configured secret is under 32 characters, then it answers 401 or 503 and drains nothing; with the right secret it drains due rows.
- AC-008 (FR-001..FR-007): Given the local stack, when a signed delivery is passed twice to the real handler backed by the Postgres store (GitHub faked), then `webhook_deliveries` and `publish_outbox` hold exactly the rows AC-001 expects.

## Edge cases
- Concurrent duplicates: two requests with the same delivery id race. The primary key lets only one insert win; the other sees `received` and reprocesses. That's safe, because reconcile and the publisher's head check are idempotent; at worst GitHub gets one redundant identical check run.
- A delivery with no `X-GitHub-Delivery` header is refused with 400 (GitHub always sends one).
- Ignored events (other actions, untrusted checks) are still recorded and marked `processed`, so a redelivery is a cheap duplicate.
- Two outbox rows for the same head: both may be sent; GitHub uses the newest check run, and reconcile's re-read converges, as today.
- The drain must not run two sends of the same row at once: a row is taken with `status = 'pending' and next_attempt_at <= now()` and updated to the next attempt time before sending (a lease), so a parallel drain skips it.

## Non-functional
- Latency: the webhook still answers within GitHub's 10 s limit; T-004's push-to-pending timing should not get worse by more than about 1 s (re-measure with `scripts/t004/prove-enforcement.mjs`).
- Security: the drain secret lives in Amplify secrets only; outbox rows hold no tokens (an installation token is minted at send time).

## Dependencies and access
- `@aws-sdk/credential-providers` for `fromNodeProviderChain()`, so deployed server code signs as `service_role` (the Amplify docs' documented pattern). New dependency: needs Chintan's yes.
- The local stack (running) and T-005's tables (PR #9).

## Rollback
- Code: revert the route change; the spike's direct-publish path comes back.
- Schema: no down migrations. A new migration drops `publish_outbox` and the added `webhook_deliveries` columns. Neither holds anything that must be kept: deliveries are an idempotency log, and the outbox is transient.

## Reviewers
- Codex (required: API, migrations) and Gemini.

## Open questions
- none

## Answers
- 2026-12-10 · Plan rule 6 (enforcement rules) defines the outbox; GitHub's redelivery keeps the delivery id, so dedupe uses a status, not existence alone.

## Tasks
- [x] 1. Migration 3: delivery status columns, `publish_outbox`, RLS, no grants.
- [x] 2. `LedgerStore` interface, in-memory and Postgres implementations.
- [x] 3. Route: claim delivery, process, finish; reconcile enqueues; drain with head check, backoff, lease.
- [x] 4. Drain endpoint with shared-secret guard.
- [x] 5. Unit tests (AC-001..AC-005, AC-007) with the in-memory store and a fake GitHub; local-stack tests (AC-006, AC-008).
- [ ] 6. Lint, typecheck, tests, build; code-reviewer; PR.

## Convergence
Converged 2026-12-10 (Claude), before review.
- AC-001–AC-005 and AC-007: `src/lib/github/webhook-handler.test.ts` (in-memory store, fake GitHub). AC-006 and AC-008: `src/lib/ledger/outbox.integration.test.ts` on the local stack (Postgres store behind the real handler). Also covered: a publish GitHub refuses is deferred, not duplicated; ignored events are recorded; bad signature or missing delivery id never touches the ledger; leases stop a parallel drain; a racing pair of real Postgres drains leases a row once.
- Found while testing: the handler's drain sent every due row through the current request's repo client, so another repo's queued row would have been checked against the wrong repo. Fixed (each row uses its own installation); a cross-repo test fails on the old code.
- Mutation check: removing the duplicate check, the head check, or the per-row client each fails the matching test.
- Route smoke test on the local dev server is not possible without the App's secrets there; the handler is exercised directly instead. Verify on preview after deploy.
