import { describe, expect, it } from "vitest";
import type { GatePolicy } from "../contracts";
import { MemoryLedgerStore, type RevisionInput } from "../ledger/store";
import { JobDeadlineError } from "./jobs";
import { ciStatus, eligible, ledgerDecider } from "./ledger-decider";
import { policyFromTrusted, policyVersion } from "./policy";
import { GATE_CHECK_NAME, reconcileGate, type GateGitHub, type PullSnapshot } from "./reconcile";
import type { ObservedCheckRun, SpikeVerdict } from "./spike";

const OUR_APP = 777;
const CI = 15368;
const OTHER = 4242;
const A = "a".repeat(40);
const B = "c".repeat(40);
const BASE = "b".repeat(40);
const BASE2 = "d".repeat(40);
const ref = { githubInstallationId: 42, owner: "acme", repo: "demo" };
const verifyOnly = policyFromTrusted([{ appId: CI, name: "verify" }]);

/** GitHub for one PR: check runs (stamped with the shared clock), and our published gate checks. */
class FakeGitHub implements GateGitHub {
  nextId = 1;
  runs: ObservedCheckRun[] = [];
  pull: PullSnapshot = { number: 1, state: "open", headSha: A, isFork: false, baseSha: BASE, baseRepoId: 99 };
  published: SpikeVerdict["kind"][] = [];
  constructor(private readonly clock: () => Date) {}
  ci(name: string, status: string, conclusion: string | null, sha = this.pull.headSha, app = CI) {
    const run = { id: this.nextId++, name, headSha: sha, status, conclusion, producerAppId: app, startedAt: this.clock().toISOString() };
    this.runs.push(run);
    return run;
  }
  async getPull() {
    return { ...this.pull };
  }
  async listCheckRuns(sha: string) {
    const runs = this.runs.filter((r) => r.headSha === sha).map((r) => ({ ...r }));
    return { runs, complete: true, totalCount: runs.length };
  }
  async publish(sha: string, verdict: SpikeVerdict) {
    this.published.push(verdict.kind);
    this.runs.push({
      id: this.nextId++,
      name: GATE_CHECK_NAME,
      headSha: sha,
      status: verdict.kind === "pending" ? "in_progress" : "completed",
      conclusion: verdict.kind === "pending" ? null : verdict.kind === "pass" ? "success" : "failure",
      producerAppId: OUR_APP,
    });
  }
}

function setup(policy: GatePolicy = verifyOnly) {
  let now = 1_000_000;
  const clock = () => new Date(now);
  const tick = (ms = 1_000) => void (now += ms);
  const store = new MemoryLedgerStore();
  store.clock = clock;
  const gh = new FakeGitHub(clock);
  const run = (p: GatePolicy = policy) => reconcileGate(gh, 1, ledgerDecider(store, ref, p), OUR_APP);
  const evidenceOf = async (revisionIndex: number) => (await store.snapshot(store.revisions[revisionIndex].id)).evidence;
  return { store, gh, run, tick, evidenceOf };
}

const revisionInput = (over: Partial<RevisionInput> = {}): RevisionInput => ({
  ...ref,
  accountLogin: "acme",
  githubRepoId: 99,
  fullName: "acme/demo",
  prNumber: 1,
  headSha: A,
  baseSha: BASE,
  policyVersion: "sha256:" + "0".repeat(64),
  ...over,
});

describe("reconcile over the ledger (T-007)", () => {
  it("test_ac_001: a push after green starts a new revision: pending with no evidence, then only the new head's runs count (adversarial test 2)", async () => {
    const { store, gh, run, tick, evidenceOf } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");

    tick();
    gh.pull.headSha = B; // the agent pushes
    expect((await run()).verdict).toBe("pending");
    expect(store.revisions.map((r) => r.headSha)).toEqual([A, B]);
    expect(await evidenceOf(1)).toEqual([]);

    gh.ci("verify", "completed", "failure", B);
    expect((await run()).verdict).toBe("fail");
    gh.ci("verify", "completed", "success", B); // a re-run on B
    expect((await run()).verdict).toBe("pass");
    expect(gh.published).toEqual(["pass", "pending", "fail", "pass"]);
  });

  it("test_ac_001: a base change on the same head starts over; the old runs still on the head don't count (Codex P1)", async () => {
    const { gh, run, tick, evidenceOf } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");

    tick();
    gh.pull.baseSha = BASE2; // main moved; GitHub still lists the old passing run on the head
    expect((await run()).verdict).toBe("pending");
    expect(await evidenceOf(1)).toEqual([]);

    tick();
    gh.ci("verify", "completed", "success"); // CI re-run after the base change
    expect((await run()).verdict).toBe("pass");
    expect((await evidenceOf(1)).map((e) => e.attemptNum)).toEqual([1]);
  });

  it("test_ac_002: a failing re-run after a pass turns the gate red (adversarial test 3)", async () => {
    const { gh, run, evidenceOf } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");
    gh.ci("verify", "completed", "failure");
    expect((await run()).verdict).toBe("fail");
    expect((await evidenceOf(0)).map((e) => [e.attemptNum, e.status])).toEqual([
      [1, "pass"],
      [2, "fail"],
    ]);
  });

  it("test_ac_003: an older CI run recorded after a newer one is stored but never counts (adversarial test 4)", async () => {
    const { store } = setup();
    const { revisionId } = await store.syncRevision(revisionInput());
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 20, status: "running" });
    const late = await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 10, status: "pass" });
    expect(late).toMatchObject({ attemptNum: 2, counts: false });
    const { evidence } = await store.snapshot(revisionId);
    expect(evidence.map((e) => [e.attemptNum, e.status, e.counts])).toEqual([
      [1, "running", true],
      [2, "pass", false],
    ]);
  });

  it("test_ac_003: a running re-run keeps the gate pending while the earlier attempt's pass is on record (adversarial test 4)", async () => {
    const { gh, run } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");
    gh.ci("verify", "in_progress", null); // re-run requested
    expect((await run()).verdict).toBe("pending");
  });

  it("test_ac_004: a required check still running keeps the gate pending (adversarial test 5)", async () => {
    const { gh, run } = setup(policyFromTrusted([{ appId: CI, name: "verify" }, { appId: CI, name: "lint" }]));
    gh.ci("verify", "completed", "success");
    gh.ci("lint", "queued", null);
    expect((await run()).verdict).toBe("pending");
  });

  it("test_ac_005: a policy change starts a new revision on the same head; runs from before it don't count (adversarial test 10)", async () => {
    const strict = policyFromTrusted([{ appId: CI, name: "verify" }, { appId: CI, name: "lint" }]);
    const { store, gh, run, tick, evidenceOf } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");

    tick();
    expect((await run(strict)).verdict).toBe("pending");
    expect(store.revisions.map((r) => r.policyVersion)).toEqual([policyVersion(verifyOnly), policyVersion(strict)]);
    tick();
    gh.ci("lint", "completed", "success");
    expect((await run(strict)).verdict).toBe("pending"); // verify passed before the policy changed
    gh.ci("verify", "completed", "success");
    expect((await run(strict)).verdict).toBe("pass");
    expect((await evidenceOf(1)).map((e) => e.source)).toEqual(["lint", "verify"]);
  });

  it("test_ac_013: returning to an earlier policy (A → B → A) starts a new generation; A's old pass does not come back (Codex P1)", async () => {
    const strict = policyFromTrusted([{ appId: CI, name: "verify" }, { appId: CI, name: "lint" }]);
    const { store, gh, run, tick, evidenceOf } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");
    tick();
    expect((await run(strict)).verdict).toBe("pending");
    tick();
    expect((await run()).verdict).toBe("pending"); // back to A: the old run predates this activation
    expect(store.revisions).toHaveLength(3);
    expect(store.revisions[2].id).not.toBe(store.revisions[0].id);
    expect(store.revisions[2].policyVersion).toBe(store.revisions[0].policyVersion);
    expect(await evidenceOf(2)).toEqual([]);
    expect((await run()).verdict).toBe("pending"); // observing A again is idempotent: same generation
    expect(store.revisions).toHaveLength(3);
    tick();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");
    expect((await evidenceOf(2)).map((e) => e.source)).toEqual(["verify"]);
  });

  it("test_ac_013: returning to an earlier base on the same head (A → B → A) also starts over (Codex P1)", async () => {
    const { store, gh, run, tick } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");
    tick();
    gh.pull.baseSha = BASE2;
    expect((await run()).verdict).toBe("pending");
    tick();
    gh.pull.baseSha = BASE;
    expect((await run()).verdict).toBe("pending");
    expect(store.revisions.map((r) => r.baseSha)).toEqual([BASE, BASE2, BASE]);
  });

  it("syncing the current tuple again reuses its revision", async () => {
    const store = new MemoryLedgerStore();
    const first = await store.syncRevision(revisionInput());
    const again = await store.syncRevision(revisionInput());
    expect(again).toEqual(first);
    expect(store.revisions).toHaveLength(1);
  });

  it("test_ac_007: an unchanged re-evaluation appends no decision; a change appends exactly one", async () => {
    const { store, gh, run } = setup();
    gh.ci("verify", "in_progress", null);
    await run();
    await run();
    expect(store.decisions.map((d) => d.decision)).toEqual(["pending"]);
    gh.runs[0] = { ...gh.runs[0], status: "completed", conclusion: "success" };
    await run();
    await run();
    expect(store.decisions.map((d) => d.decision)).toEqual(["pending", "pass"]);
  });

  it("test_ac_009: an untrusted check of the same name, or a run on another commit, is never recorded", async () => {
    const { gh, run, evidenceOf } = setup();
    gh.ci("verify", "completed", "success", A, OTHER); // same name, another app
    gh.ci("verify", "completed", "success", B); // another commit
    expect((await run()).verdict).toBe("pending");
    expect(await evidenceOf(0)).toEqual([]);
  });

  it("test_ac_009: the decider itself drops a run reported for another commit, whatever the caller passes", async () => {
    const { store, gh } = setup();
    const decide = ledgerDecider(store, ref, verifyOnly);
    const elsewhere = { id: 5, name: "verify", headSha: B, status: "completed", conclusion: "success", producerAppId: CI };
    expect((await decide(gh.pull, [elsewhere])).kind).toBe("pending");
    expect((await store.snapshot(store.revisions[0].id)).evidence).toEqual([]);
  });

  it("test_ac_010: two producers' same-named checks are separate streams; one can't hide or mark late the other's runs (Codex P1)", async () => {
    const { store, gh, run } = setup(policyFromTrusted([{ appId: CI, name: "verify" }, { appId: OTHER, name: "verify" }]));
    gh.ci("verify", "completed", "success", A, CI);
    expect((await run()).verdict).toBe("pending"); // the other producer hasn't reported
    gh.ci("verify", "completed", "failure", A, OTHER);
    gh.ci("verify", "completed", "success", A, CI); // a newer pass from the first producer
    expect((await run()).verdict).toBe("fail");
    const { evidence } = await store.snapshot(store.revisions[0].id);
    expect(evidence.map((e) => [e.producerAppId, e.attemptNum, e.counts])).toEqual([
      [CI, 1, true],
      [OTHER, 1, true],
      [CI, 2, true],
    ]);
  });

  it("test_ac_011: an evaluation whose snapshot went stale never writes its verdict (Codex P1)", async () => {
    const { store } = setup();
    const { revisionId } = await store.syncRevision(revisionInput());
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 1, status: "pass" });
    const old = await store.snapshot(revisionId); // evaluation 1 reads a passing snapshot and stalls
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 2, status: "fail" });
    const fresh = await store.snapshot(revisionId);
    expect(await store.recordDecision(revisionId, fresh.version, { decision: "fail", reasons: ["x"] })).toBe("appended");
    expect(await store.recordDecision(revisionId, old.version, { decision: "pass", reasons: ["y"] })).toBe("stale");
    expect(store.decisions.map((d) => d.decision)).toEqual(["fail"]);

    // A revision that's no longer the PR's current one can't record either.
    const pushed = await store.syncRevision(revisionInput({ headSha: B }));
    expect(pushed.revisionId).not.toBe(revisionId);
    expect(await store.recordDecision(revisionId, (await store.snapshot(revisionId)).version, { decision: "pass", reasons: [] })).toBe("stale");
  });

  it("test_ac_011: the decider re-reads after a concurrent change and records the newer verdict", async () => {
    const { store, gh } = setup();
    gh.ci("verify", "completed", "success");
    // Between the decider's snapshot and its write, another worker records a failing re-run.
    const realSnapshot = store.snapshot.bind(store);
    let interfered = false;
    store.snapshot = async (id) => {
      const snap = await realSnapshot(id);
      if (!interfered) {
        interfered = true;
        await store.recordCiRun(id, { source: "verify", producerAppId: CI, checkRunId: 99, status: "fail" });
      }
      return snap;
    };
    const verdict = await ledgerDecider(store, ref, verifyOnly)(gh.pull, gh.runs);
    expect(verdict.kind).toBe("fail");
    expect(store.decisions.map((d) => d.decision)).toEqual(["fail"]);
  });

  it("test_ac_012: a worker past its deadline writes nothing to the ledger: no revision, evidence or decision (review P1)", async () => {
    const { store, gh } = setup();
    gh.ci("verify", "completed", "success");
    const expired = {
      assertCanPublish: () => {
        throw new JobDeadlineError("job 1: past its deadline, so it may not publish");
      },
    };
    await expect(reconcileGate(gh, 1, ledgerDecider(store, ref, verifyOnly), OUR_APP, undefined, expired)).rejects.toThrow(/past its deadline/);
    expect(store.revisions).toEqual([]);
    expect(store.evidence).toEqual([]);
    expect(store.decisions).toEqual([]);
    expect(gh.published).toEqual([]);

    // The deadline passes part-way: what's done stays, nothing after it is written.
    let calls = 0;
    const midway = {
      assertCanPublish: () => {
        if (++calls > 2) throw new JobDeadlineError("late");
      },
    };
    await expect(reconcileGate(gh, 1, ledgerDecider(store, ref, verifyOnly), OUR_APP, undefined, midway)).rejects.toThrow(/late/);
    expect(store.revisions).toHaveLength(1);
    expect(store.decisions).toEqual([]);
  });

  it("eligibility: the first revision for a head takes every run; a later one only runs started since, never one with no start time", () => {
    const since = new Date(5_000);
    expect(eligible({ startedAt: null }, null)).toBe(true);
    expect(eligible({ startedAt: new Date(4_999).toISOString() }, since)).toBe(false);
    expect(eligible({ startedAt: new Date(5_000).toISOString() }, since)).toBe(true);
    expect(eligible({ startedAt: null }, since)).toBe(false);
    expect(eligible({ startedAt: "garbage" }, since)).toBe(false);
  });

  it("maps GitHub's check-run state to an evidence status; only success passes", () => {
    expect(ciStatus({ status: "queued", conclusion: null })).toBe("pending");
    expect(ciStatus({ status: "in_progress", conclusion: null })).toBe("running");
    expect(ciStatus({ status: "completed", conclusion: "success" })).toBe("pass");
    for (const c of ["failure", "cancelled", "timed_out", "neutral", "skipped", "action_required", null]) {
      expect(ciStatus({ status: "completed", conclusion: c })).toBe("fail");
    }
  });
});
