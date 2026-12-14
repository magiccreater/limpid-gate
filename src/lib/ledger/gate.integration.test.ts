/**
 * T-007 on the LOCAL Amplify stack: revisions, server-numbered attempts and
 * decisions in Postgres, and reconcile over that ledger.
 *
 *   LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:<port> npx vitest run src/lib/ledger
 */
import { randomBytes, randomInt } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { evaluateGate } from "../gate/evaluate";
import { ledgerDecider } from "../gate/ledger-decider";
import { policyFromTrusted } from "../gate/policy";
import { GATE_CHECK_NAME, reconcileGate, type GateGitHub, type PullSnapshot } from "../gate/reconcile";
import type { ObservedCheckRun, SpikeVerdict } from "../gate/spike";
import { PostgresLedgerStore, type RevisionInput } from "./store";

const RUN = process.env.LIMPID_DB_TESTS === "1";
const URL_ = process.env.LIMPID_BACKEND_URL ?? "";
const CI = 15368;
const sha = () => randomBytes(20).toString("hex");
const version = () => `sha256:${randomBytes(32).toString("hex")}`;

function revisionInput(over: Partial<RevisionInput> = {}): RevisionInput {
  const installation = randomInt(1, 2 ** 40);
  return {
    githubInstallationId: installation,
    accountLogin: "acme",
    githubRepoId: randomInt(1, 2 ** 40),
    fullName: "acme/demo",
    prNumber: 1,
    headSha: sha(),
    baseSha: sha(),
    policyVersion: version(),
    ...over,
  };
}

class FakeGitHub implements GateGitHub {
  nextId = randomInt(1_000, 1_000_000);
  runs: ObservedCheckRun[] = [];
  published: SpikeVerdict["kind"][] = [];
  constructor(public pull: PullSnapshot) {}
  ci(name: string, status: string, conclusion: string | null, app = CI, startedAt = new Date()) {
    this.runs.push({ id: this.nextId++, name, headSha: this.pull.headSha, status, conclusion, producerAppId: app, startedAt: startedAt.toISOString() });
  }
  async getPull() {
    return { ...this.pull };
  }
  async listCheckRuns(s: string) {
    const runs = this.runs.filter((r) => r.headSha === s);
    return { runs, complete: true, totalCount: runs.length };
  }
  async publish(s: string, verdict: SpikeVerdict) {
    this.published.push(verdict.kind);
    this.runs.push({ id: this.nextId++, name: GATE_CHECK_NAME, headSha: s, status: verdict.kind === "pending" ? "in_progress" : "completed", conclusion: verdict.kind === "pending" ? null : verdict.kind === "pass" ? "success" : "failure", producerAppId: 777 });
  }
}

describe.skipIf(!RUN)("T-007 gate ledger (local stack)", () => {
  let svc: ReturnType<typeof createClient>;
  let store: PostgresLedgerStore;
  let anon: ReturnType<typeof createClient>;

  beforeAll(() => {
    if (!["127.0.0.1", "localhost", "::1"].includes(new URL(URL_).hostname)) throw new Error(`Refusing non-local backend ${URL_}`);
    svc = createClient(URL_, { awsCredentialsProvider: async () => ({ accessKeyId: "local", secretAccessKey: "local" }) });
    store = new PostgresLedgerStore(svc);
    anon = createClient(URL_, "hpk_v1.local", { auth: { authMode: "token", sessionStore: "memory" } });
  });

  it("test_ac_008: anon can't call the new helpers (permission denied)", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["limpid_sync_revision", { p_installation: 1, p_account: "a", p_github_repo_id: 1, p_full_name: "a/b", p_pr: 1, p_head: sha(), p_base: sha(), p_policy_version: version() }],
      ["limpid_lock_revision", { p_revision: 1 }],
      ["limpid_record_ci_run", { p_revision: 1, p_source: "verify", p_producer: CI, p_check_run_id: 1, p_status: "pass" }],
      ["limpid_start_attempt", { p_revision: 1, p_kind: "model_review", p_source: "anthropic" }],
      ["limpid_finish_attempt", { p_evidence: 1, p_status: "pass" }],
      ["limpid_revision_snapshot", { p_revision: 1 }],
      ["limpid_record_decision", { p_revision: 1, p_version: 0, p_decision: "pass", p_reasons: [] }],
    ];
    for (const [fn, args] of calls) {
      const res = await anon.rpc(fn, args);
      expect(`${fn}: ${res.error?.code}`).toBe(`${fn}: 42501`);
    }
  });

  it("syncRevision is idempotent and a new head, base or policy version is a new revision on the same PR", async () => {
    const input = revisionInput();
    const first = await store.syncRevision(input);
    expect(first.eligibleSince).toBeNull(); // the PR's first revision for this head
    expect(await store.syncRevision(input)).toEqual(first);
    const pushed = await store.syncRevision({ ...input, headSha: sha() });
    const rebased = await store.syncRevision({ ...input, baseSha: sha() });
    const repoliced = await store.syncRevision({ ...input, policyVersion: version() });
    expect(new Set([first.revisionId, pushed.revisionId, rebased.revisionId, repoliced.revisionId]).size).toBe(4);
    expect(pushed.eligibleSince).toBeNull(); // a new head: every run on it can count
    expect(rebased.eligibleSince).toBeInstanceOf(Date); // same head, new base: only runs since then
    expect(repoliced.eligibleSince).toBeInstanceOf(Date);
    expect(new Set([first.prId, pushed.prId, rebased.prId, repoliced.prId])).toEqual(new Set([first.prId]));
  });

  it("test_ac_006: concurrent attempts on one (revision, kind, source) get distinct consecutive numbers", async () => {
    const { revisionId } = await store.syncRevision(revisionInput());
    const started = await Promise.all(Array.from({ length: 8 }, () => store.startAttempt(revisionId, "model_review", "anthropic", "global.anthropic.claude-opus-4-8")));
    expect(started.map((s) => s.attemptNum).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("test_ac_003: an older check run recorded after a newer one is stored with counts = false; a known run only moves forward", async () => {
    const { revisionId } = await store.syncRevision(revisionInput());
    expect(await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 500, status: "running" })).toMatchObject({ attemptNum: 1, counts: true });
    expect(await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 400, status: "pass" })).toMatchObject({ attemptNum: 2, counts: false });
    // The same run again: no new attempt; running never goes back to pending; a result freezes it.
    expect(await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 500, status: "pending" })).toMatchObject({ attemptNum: 1 });
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 500, status: "fail" });
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 500, status: "pass" });
    const { evidence } = await store.snapshot(revisionId);
    expect(evidence.map((e) => [e.attemptNum, e.status, e.counts])).toEqual([
      [1, "fail", true],
      [2, "pass", false],
    ]);
    const policy = policyFromTrusted([{ appId: CI, name: "verify" }]);
    expect(evaluateGate({ policy, evidence, signedOff: false }).decision).toBe("fail");

    // counts is part of an attempt's identity: not even service_role can flip it.
    const flip = await svc.from("evidence").update({ counts: true }).eq("revision_id", revisionId).eq("attempt_num", 2);
    expect(flip.error?.message ?? "").toMatch(/final|identity/);
  });

  it("test_ac_003: a late result for an older model-review attempt is stored and never counts", async () => {
    const { revisionId } = await store.syncRevision(revisionInput());
    const first = await store.startAttempt(revisionId, "model_review", "anthropic", "global.anthropic.claude-opus-4-8");
    await store.startAttempt(revisionId, "model_review", "anthropic", "global.anthropic.claude-opus-4-8");
    expect(await store.finishAttempt(first.evidenceId, { status: "pass", blockingCount: 0 })).toBe("recorded");
    expect(await store.finishAttempt(first.evidenceId, { status: "fail", blockingCount: 1 })).toBe("final");
    const { evidence } = await store.snapshot(revisionId);
    expect(evidence.map((e) => [e.attemptNum, e.status, e.modelFamily])).toEqual([
      [1, "pass", "anthropic"],
      [2, "running", "anthropic"],
    ]);
    const policy = { ...policyFromTrusted([]), minModelFamilies: 1 };
    expect(evaluateGate({ policy, evidence, signedOff: false }).decision).toBe("pending");
  });

  it("test_ac_007_ac_011: a decision is appended only when it changed and its snapshot is still current", async () => {
    const input = revisionInput();
    const { revisionId } = await store.syncRevision(input);
    const v0 = (await store.snapshot(revisionId)).version;
    expect(await store.recordDecision(revisionId, v0, { decision: "pending", reasons: ["waiting"] })).toBe("appended");
    expect(await store.recordDecision(revisionId, v0, { decision: "pending", reasons: ["waiting"] })).toBe("unchanged");

    // A passing snapshot, then a newer failure lands before the pass is written: the pass is stale.
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 1, status: "pass" });
    const passing = await store.snapshot(revisionId);
    await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 2, status: "fail" });
    const failing = await store.snapshot(revisionId);
    expect(failing.version).toBeGreaterThan(passing.version);
    expect(await store.recordDecision(revisionId, failing.version, { decision: "fail", reasons: ["f"] })).toBe("appended");
    expect(await store.recordDecision(revisionId, passing.version, { decision: "pass", reasons: ["p"] })).toBe("stale");

    // Once the PR moved to another revision, the old one can't record.
    await store.syncRevision({ ...input, headSha: sha() });
    expect(await store.recordDecision(revisionId, (await store.snapshot(revisionId)).version, { decision: "pass", reasons: [] })).toBe("stale");
    const rows = await svc.from("gate_decisions").select("decision").eq("revision_id", revisionId).order("id");
    expect(rows.data?.map((r) => r.decision)).toEqual(["pending", "fail"]);
  });

  it("test_ac_010: a CI attempt without a producer is refused; scans keep one attempt stream per (kind, source)", async () => {
    const { revisionId } = await store.syncRevision(revisionInput());
    const rev = await svc.from("revisions").select("installation_id").eq("id", revisionId).single();
    const base = { installation_id: rev.data!.installation_id, revision_id: revisionId, status: "pending", attempt_num: 1 };
    expect((await svc.from("evidence").insert({ ...base, kind: "ci_check", source: "verify" })).error?.code).toBe("23514");
    expect((await svc.from("evidence").insert({ ...base, kind: "secret_scan", source: "limpid-scanner" })).error).toBeNull();
    expect((await svc.from("evidence").insert({ ...base, kind: "secret_scan", source: "limpid-scanner" })).error?.code).toBe("23505");
  });

  it("test_ac_010: two producers' same-named checks are separate streams in Postgres (Codex P1)", async () => {
    const { revisionId } = await store.syncRevision(revisionInput());
    expect(await store.recordCiRun(revisionId, { source: "verify", producerAppId: CI, checkRunId: 900, status: "pass" })).toMatchObject({ attemptNum: 1, counts: true });
    // A lower run id from ANOTHER producer is not "late": it's that producer's first attempt.
    expect(await store.recordCiRun(revisionId, { source: "verify", producerAppId: 4242, checkRunId: 800, status: "fail" })).toMatchObject({ attemptNum: 1, counts: true });
    const policy = policyFromTrusted([{ appId: CI, name: "verify" }, { appId: 4242, name: "verify" }]);
    const { evidence } = await store.snapshot(revisionId);
    expect(evidence.map((e) => e.producerAppId)).toEqual([CI, 4242]);
    expect(evaluateGate({ policy, evidence, signedOff: false }).decision).toBe("fail");
  });

  it("test_ac_013: returning to an earlier tuple (A → B → A) is a new generation with none of A's evidence; the current one stays idempotent (Codex P1)", async () => {
    const input = revisionInput();
    const a = await store.syncRevision(input);
    await store.recordCiRun(a.revisionId, { source: "verify", producerAppId: CI, checkRunId: 1, status: "pass" });
    const b = await store.syncRevision({ ...input, policyVersion: version() });
    const back = await store.syncRevision(input);
    expect(new Set([a.revisionId, b.revisionId, back.revisionId]).size).toBe(3);
    expect(back.eligibleSince).toBeInstanceOf(Date);
    expect((await store.snapshot(back.revisionId)).evidence).toEqual([]);
    expect((await store.snapshot(back.revisionId)).current).toBe(true);
    expect((await store.snapshot(a.revisionId)).current).toBe(false);
    expect(await store.syncRevision(input)).toEqual(back);
  });

  it("test_ac_013: reconcile over Postgres: a policy reverted to A needs fresh CI (Codex P1)", async () => {
    const ref = { githubInstallationId: randomInt(1, 2 ** 40), owner: "acme", repo: "demo" };
    const gh = new FakeGitHub({ number: 1, state: "open", headSha: sha(), isFork: false, baseSha: sha(), baseRepoId: randomInt(1, 2 ** 40) });
    const verify = policyFromTrusted([{ appId: CI, name: "verify" }]);
    const strict = policyFromTrusted([{ appId: CI, name: "verify" }, { appId: CI, name: "lint" }]);
    const run = (p = verify) => reconcileGate(gh, 1, ledgerDecider(store, ref, p), 777);
    gh.ci("verify", "completed", "success", CI, new Date(Date.now() - 60_000));
    expect((await run()).verdict).toBe("pass");
    expect((await run(strict)).verdict).toBe("pending");
    expect((await run()).verdict).toBe("pending");
    gh.ci("verify", "completed", "success", CI, new Date(Date.now() + 1_000));
    expect((await run()).verdict).toBe("pass");
  });

  it("test_ac_001_ac_005: reconcile over the Postgres ledger: a push, a base change and a policy change each start over (adversarial tests 2 and 10)", async () => {
    const ref = { githubInstallationId: randomInt(1, 2 ** 40), owner: "acme", repo: "demo" };
    const gh = new FakeGitHub({ number: 1, state: "open", headSha: sha(), isFork: false, baseSha: sha(), baseRepoId: randomInt(1, 2 ** 40) });
    const verify = policyFromTrusted([{ appId: CI, name: "verify" }]);
    const strict = policyFromTrusted([{ appId: CI, name: "verify" }, { appId: CI, name: "lint" }]);
    const run = (p = verify) => reconcileGate(gh, 1, ledgerDecider(store, ref, p), 777);
    const ago = new Date(Date.now() - 60_000);

    gh.ci("verify", "completed", "success", CI, ago);
    expect((await run()).verdict).toBe("pass");
    expect((await run(strict)).verdict).toBe("pending"); // policy change: the old verify run doesn't count
    gh.pull = { ...gh.pull, baseSha: sha() }; // base change on the same head
    expect((await run()).verdict).toBe("pending");
    gh.ci("verify", "completed", "success", CI, new Date(Date.now() + 1_000)); // re-run after the change
    expect((await run()).verdict).toBe("pass");
    gh.pull = { ...gh.pull, headSha: sha() }; // push
    expect((await run()).verdict).toBe("pending");
    gh.ci("verify", "completed", "success");
    expect((await run()).verdict).toBe("pass");
    expect(gh.published).toEqual(["pass", "pending", "pass", "pending", "pass"]);
  });
});
