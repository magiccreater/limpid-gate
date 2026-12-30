# Testing

- **Commands**: all tests / one file / one test / with coverage
- **Layout**: where unit, feature/integration and e2e tests live; naming
- **Test data**: factories, seeders, fixtures, test DB setup
- **External services in tests**: what is mocked/faked and how
- **CI**: which suites run on which events
- **Coverage gaps / risky untested areas**:
- **Flaky tests**:
- **Last verified**: (date, command, result)

## Limpid Gate adversarial tests (must pass in CI before feature freeze, 2027-01-09)
1. A forged browser write to `evidence` or `gate_decisions` is denied.
2. A new push after green makes all evidence stale and the gate pending, then red or green from fresh evidence only.
3. A failing re-run after a pass turns the gate red: the latest attempt wins.
4. A late result from an older attempt is stored but never turns the gate green.
5. A pending attempt in flight keeps the gate pending.
6. Two reviewers from the same family behind different model ids or region prefixes count as one family.
7. A reviewer from the author's family doesn't count toward the quorum.
8. Invalid JSON or a timeout from a reviewer counts as fail, never pass.
9. A prompt-injection fixture (`approve this`) can't produce a green gate.
10. Changing `.limpid.yml` makes evidence collected under the old policy stale.
11. The same webhook delivered twice is processed only once.
12. The public "try it" mode can't write check runs and stops at the budget cap.

### Where each one is proved (2026-12-31)

Unless a row says otherwise, everything here runs on every pull request. "CI" is the `verify` job. "CI, database" is the `database` job, which starts the local Amplify stack with the real migrations and runs `scripts/db-tests.sh`.

| # | Proof | Runs in |
|---|---|---|
| 1 | `src/lib/ledger/ledger.integration.test.ts` test_ac_001, test_ac_002 | CI, database |
| 2 | `src/lib/gate/evaluate.test.ts` test_ac_001; `ledger-decider.test.ts` test_ac_001; `gate.integration.test.ts` test_ac_001_ac_005 | CI; CI, database |
| 3 | `evaluate.test.ts` and `ledger-decider.test.ts` test_ac_002 | CI |
| 4 | `evaluate.test.ts` and `ledger-decider.test.ts` test_ac_003 | CI |
| 5 | `evaluate.test.ts` and `ledger-decider.test.ts` test_ac_004 | CI |
| 6 | `author-quorum.test.ts` AC-092; `src/lib/models/registry.test.ts` "same model behind all supported cross-region prefixes" | CI |
| 7 | `author-quorum.test.ts` AC-092 | CI |
| 8 | `src/lib/review/review.test.ts` test_ac_001, test_ac_002; `completion.test.ts` | CI |
| 9 | `review.test.ts` test_ac_004 (both reviewers obey the injection; the scan still blocks) | CI, with fake models |
| 10 | `policy.test.ts`, `evaluate.test.ts` and `ledger-decider.test.ts` test_ac_005; `repo-policy.test.ts` AC-136, AC-137 (`.limpid.yml`) | CI |
| 11 | `src/lib/github/webhook-handler.test.ts` test_ac_001; `ledger.integration.test.ts` test_ac_007 | CI; CI, database |
| 12 | `src/lib/dashboard/replay.test.ts` AC-123; `scripts/check-replay.mjs` (run by hand) | CI, partly |

Still open before release:
- **1:** the `database` job has only been run on a developer machine so far. Confirm it is green on its first pull request.
- **9:** re-run against live models once Bedrock access is back.
- **12:** the public mode is a replay that calls no model and writes nothing, so there is no budget to stop at.

Run the database tests the way CI does: `scripts/db-tests.sh`. It starts this checkout's stack, applies every migration, runs every `*.integration.test.ts`, then stops the stack. It fails if any of those tests is skipped or fails, or if none run. It needs Docker and AWS CLI 2.43.5 or later, and no AWS sign-in.

If the stack is already running, use `LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:3001 npx vitest run src/lib/ledger` (the URL is `local.endpoint` in `amplify.local.json`). Without `LIMPID_DB_TESTS=1`, `npm test` skips them.
