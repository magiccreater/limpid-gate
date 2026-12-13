import { describe, expect, it } from "vitest";
import type { GatePolicy } from "../contracts";
import { MemoryLedgerStore } from "../ledger/store";
import { ciStatus, ledgerDecider } from "./ledger-decider";
import { policyFromTrusted, policyVersion } from "./policy";
import { GATE_CHECK_NAME, reconcileGate, type GateGitHub, type PullSnapshot } from "./reconcile";
import type { ObservedCheckRun, SpikeVerdict } from "./spike";

const OUR_APP = 777;
const CI = 15368;
const A = "a".repeat(40);
const B = "c".repeat(40);
const BASE = "b".repeat(40);
const ref = { githubInstallationId: 42, owner: "acme", repo: "demo" };

/** GitHub for one PR: check runs, and our published gate checks. */
class FakeGitHub implements GateGitHub {
  nextId = 1;
  runs: ObservedCheckRun[] = [];
  pull: PullSnapshot = { number: 1, state: "open", headSha: A, isFork: false, baseSha: BASE, baseRepoId: 99 };
  published: SpikeVerdict["kind"][] = [];
  ci(name: string, status: string, conclusion: string | null, sha = this.pull.headSha, app = CI) {
    const run = { id: this.nextId++, name, headSha: sha, status, conclusion, producerAppId: app };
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

function setup(policy: GatePolicy = policyFromTrusted([{ appId: CI, name: "verify" }])) {
  const store = new MemoryLedgerStore();
  const gh = new FakeGitHub();
  const run = (p: GatePolicy = policy) => reconcileGate(gh, 1, ledgerDecider(store, ref, p), OUR_APP);
  return { store, gh, run };
}

describe("reconcile over the ledger (T-007)", () => {
  it("test_ac_001: a push after green starts a new revision: pending with no evidence, then only the new head's runs count (adversarial test 2)", async () => {
    const { store, gh, run } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");

    gh.pull.headSha = B; // the agent pushes
    expect((await run()).verdict).toBe("pending");
    expect(store.revisions.map((r) => r.headSha)).toEqual([A, B]);
    const revB = store.revisions[1].id;
    expect(await store.listEvidence(revB)).toEqual([]);

    gh.ci("verify", "completed", "failure", B);
    expect((await run()).verdict).toBe("fail");
    gh.ci("verify", "completed", "success", B); // a re-run on B
    expect((await run()).verdict).toBe("pass");
    expect(gh.published).toEqual(["pass", "pending", "fail", "pass"]);
  });

  it("test_ac_002: a failing re-run after a pass turns the gate red (adversarial test 3)", async () => {
    const { store, gh, run } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");
    gh.ci("verify", "completed", "failure");
    expect((await run()).verdict).toBe("fail");
    expect((await store.listEvidence(store.revisions[0].id)).map((e) => [e.attemptNum, e.status])).toEqual([
      [1, "pass"],
      [2, "fail"],
    ]);
  });

  it("test_ac_003: an older CI run recorded after a newer one is stored but never counts (adversarial test 4)", async () => {
    const { store } = setup();
    const { revisionId } = await store.syncRevision({ ...ref, accountLogin: "acme", githubRepoId: 99, fullName: "acme/demo", prNumber: 1, headSha: A, baseSha: BASE, policyVersion: "sha256:" + "0".repeat(64) });
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 20, status: "running" });
    const late = await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 10, status: "pass" });
    expect(late).toMatchObject({ attemptNum: 2, counts: false });
    const evidence = await store.listEvidence(revisionId);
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

  it("test_ac_005: a policy change starts a new revision on the same head; old passes don't count (adversarial test 10)", async () => {
    const strict = policyFromTrusted([{ appId: CI, name: "verify" }, { appId: CI, name: "lint" }]);
    const { store, gh, run } = setup();
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");

    expect((await run(strict)).verdict).toBe("pending");
    expect(store.revisions.map((r) => r.policyVersion)).toEqual([policyVersion(policyFromTrusted([{ appId: CI, name: "verify" }])), policyVersion(strict)]);
    gh.ci("lint", "completed", "success");
    expect((await run(strict)).verdict).toBe("pass");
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
    const { store, gh, run } = setup();
    gh.ci("verify", "completed", "success", A, 4242); // same name, another app
    gh.ci("verify", "completed", "success", B); // another commit
    expect((await run()).verdict).toBe("pending");
    expect(await store.listEvidence(store.revisions[0].id)).toEqual([]);
  });

  it("test_ac_009: the decider itself drops a run reported for another commit, whatever the caller passes", async () => {
    const { store, gh } = setup();
    const decide = ledgerDecider(store, ref, policyFromTrusted([{ appId: CI, name: "verify" }]));
    const elsewhere = { id: 5, name: "verify", headSha: B, status: "completed", conclusion: "success", producerAppId: CI };
    expect((await decide(gh.pull, [elsewhere])).kind).toBe("pending");
    expect(await store.listEvidence(store.revisions[0].id)).toEqual([]);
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
