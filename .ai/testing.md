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

Covered so far by the stateless spike (`src/lib/gate/*.test.ts`): 2, 3 and 5 against GitHub's check runs only. Each must be re-proved against the ledger.
Covered by the ledger schema (`src/lib/ledger/ledger.integration.test.ts`, local stack, `LIMPID_DB_TESTS=1`): 1 (forged browser writes denied) and the database side of 11 (a delivery id is recorded once).

Covered by the gate ledger (T-007): 2, 3, 4, 5 and 10. The pure rules are in `src/lib/gate/evaluate.test.ts` and reconcile over the ledger in `src/lib/gate/ledger-decider.test.ts`. Postgres attempt numbering, late CI runs and decisions are in `src/lib/ledger/gate.integration.test.ts`.

Run the database tests: start the stack with `aws amplifygen3 local run`, then `LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:3001 npx vitest run src/lib/ledger` (the URL is `local.endpoint` in `amplify.local.json`).
