import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatePolicy } from "../contracts";
import { readBranchFile } from "../github/app";
import { gatePolicyFor } from "../github/webhook-handler";
import { MemoryLedgerStore } from "../ledger/store";
import { runReviewJobs } from "../review/jobs";
import { resolveAuthor, revisionPolicy } from "./authorship";
import { ledgerDecider } from "./ledger-decider";
import { policyFromTrusted, policyVersion } from "./policy";
import type { PullSnapshot } from "./reconcile";
import { MAX_POLICY_BYTES, parseRepoPolicy } from "./repo-policy";

const CI = 15368;
const NOVA = "apac.amazon.nova-pro-v1:0";
const QWEN = "qwen.qwen3-coder-480b-a35b-v1:0";
const price = { inputPerMillion: 1, outputPerMillion: 1 };
const reviews = { reviewers: [{ modelId: NOVA, family: "amazon-nova" as const }, { modelId: QWEN, family: "qwen" as const }], prices: { [NOVA]: price, [QWEN]: price }, dailyCapUsd: 1, requireTrustedAuthor: true as const };
const server = gatePolicyFor([{ appId: CI, name: "verify" }], reviews);
const pull = (file: string | null, over: Partial<PullSnapshot> = {}): PullSnapshot => ({
  number: 1, state: "open", headSha: "a".repeat(40), isFork: false, baseSha: "b".repeat(40), baseRepoId: 99, repoPolicy: parseRepoPolicy(file), ...over,
});

describe("parseRepoPolicy (T-013)", () => {
  it("AC-131: reads every documented key", () => {
    const file = `
version: 1
required_ci_checks: [test, "lint (22)"]
author: anthropic
model_reviews:
  min_distinct_families: 3
scans:
  risky_patterns: block
human_signoff: true
`;
    expect(parseRepoPolicy(file)).toEqual({
      kind: "ok",
      policy: { requiredCiChecks: ["test", "lint (22)"], author: "anthropic", minModelFamilies: 3, riskyPatterns: "block", humanSignoff: true },
    });
    expect(parseRepoPolicy(null)).toEqual({ kind: "none" });
  });

  it("AC-131: the README's example is valid", () => {
    const example = /```yaml\n(version: 1[\s\S]*?)```/.exec(readFileSync(join(__dirname, "../../../README.md"), "utf8"))?.[1];
    expect(example && parseRepoPolicy(example)).toEqual({
      kind: "ok",
      policy: { requiredCiChecks: ["test", "lint"], author: "anthropic", minModelFamilies: 2, riskyPatterns: "block", weakCrypto: "block", quantumCrypto: "warn", humanSignoff: false },
    });
  });

  it.each([
    ["empty", ""],
    ["not YAML", "version: 1\n  author: [", ],
    ["a list", "- version: 1"],
    ["no version", "author: human"],
    ["another version", "version: 2"],
    ["a misspelt key", "version: 1\nhuman_signof: true"],
    ["a misspelt nested key", "version: 1\nscans:\n  risky_pattern: block"],
    ["a duplicate key", "version: 1\nauthor: human\nauthor: openai"],
    ["no checks", "version: 1\nrequired_ci_checks: []"],
    ["a check that isn't text", "version: 1\nrequired_ci_checks: [1]"],
    ["an unknown author", "version: 1\nauthor: skynet"],
    ["an inherited object key as author", "version: 1\nauthor: constructor"],
    ["too few families", "version: 1\nmodel_reviews:\n  min_distinct_families: 1"],
    ["turning a scan off", "version: 1\nscans:\n  risky_patterns: off"],
    ["turning the secret scan off", "version: 1\nscans:\n  secrets: off"],
    ["text for a boolean", "version: 1\nhuman_signoff: \"no\""],
    ["an alias", "version: 1\nrequired_ci_checks: &a [x]\nauthor: *a"],
    ["too large", `version: 1\n#${"x".repeat(MAX_POLICY_BYTES)}`],
    ["two documents", "version: 1\n---\nversion: 1"],
  ])("AC-132: %s is invalid, never a partial policy", (_name, text) => {
    expect(parseRepoPolicy(text)).toMatchObject({ kind: "invalid", error: expect.any(String) });
  });
});

describe("the policy a pull request is judged by", () => {
  it("AC-133: the file chooses the CI checks, and can only add to the other rules", () => {
    const p = revisionPolicy(server, pull("version: 1\nrequired_ci_checks: [test]\nauthor: openai\nhuman_signoff: false\nscans: {risky_patterns: warn}\n"));
    expect(p).toMatchObject({ requiredCiChecks: [{ appId: CI, name: "test" }], secretScan: "block", patternScan: "warn", minModelFamilies: 2, authorFamily: "openai" });
    const strict: GatePolicy = { ...server, patternScan: "block", humanSignoff: true, minModelFamilies: 3 };
    expect(revisionPolicy(strict, pull("version: 1\nauthor: openai\nhuman_signoff: false\nscans: {risky_patterns: warn}\nmodel_reviews: {min_distinct_families: 2}"))).toMatchObject({ patternScan: "block", humanSignoff: true, minModelFamilies: 3 });
  });

  it("AC-134: an author's own family never counts, even if the file asks for too many", () => {
    const own = revisionPolicy(server, pull("version: 1\nauthor: qwen"));
    expect(own).toMatchObject({ authorFamily: "qwen", minModelFamilies: 2 });
    expect(revisionPolicy(server, pull("version: 1\nauthor: qwen\nmodel_reviews: {min_distinct_families: 4}")).minModelFamilies).toBe(4);
    const human = revisionPolicy(server, pull("version: 1\nauthor: human"));
    expect("authorFamily" in human).toBe(false);
    expect(human.minModelFamilies).toBe(2);
  });

  it("AC-135: without a declaration, for a fork, or with an invalid file, the author stays unverified", () => {
    expect(resolveAuthor(pull(null))).toBeNull();
    expect(resolveAuthor(pull("version: 1"))).toBeNull();
    expect(resolveAuthor(pull("version: 1\nauthor: human", { isFork: true }))).toBeNull();
    expect(resolveAuthor(pull("version: 1\nauthor: skynet"))).toBeNull();
  });

  it("AC-135: our reviewed record of the exact commits wins over the file", () => {
    const demo = pull("version: 1\nauthor: human", { baseRepoId: 1489968744, baseSha: "f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23", headSha: "6d3646e373431fa9f97ab1643530245ee70935fa" });
    expect(resolveAuthor(demo)).toBe("openai");
  });

  it("AC-136: every setting changes the policy version, and no file leaves it as it was", () => {
    const base = "version: 1\nauthor: openai\n";
    const versions = [base, "version: 1\nauthor: human\n", `${base}human_signoff: true`, `${base}required_ci_checks: [test]`, `${base}scans: {risky_patterns: block}`, `${base}model_reviews: {min_distinct_families: 3}`].map((f) => policyVersion(revisionPolicy(server, pull(f))));
    expect(new Set(versions).size).toBe(versions.length);
    const ciOnly = policyFromTrusted([{ appId: CI, name: "verify" }]);
    expect(policyVersion(revisionPolicy(ciOnly, pull(null)))).toBe(policyVersion(ciOnly));
  });
});

describe("`.limpid.yml` through the ledger and the review job", () => {
  const ref = { githubInstallationId: 42, owner: "acme", repo: "demo" };
  const ciRun = (name: string, id: number, at: Date) => ({ id, name, headSha: "a".repeat(40), status: "completed", conclusion: "success", producerAppId: CI, startedAt: at.toISOString() });

  it("AC-137: changing the file makes evidence from under the old one stale (adversarial test 10)", async () => {
    const store = new MemoryLedgerStore();
    const decide = ledgerDecider(store, ref, policyFromTrusted([{ appId: CI, name: "verify" }]));
    const runs = [ciRun("test", 1, new Date(0)), ciRun("lint", 2, new Date(0))];
    expect((await decide(pull("version: 1\nrequired_ci_checks: [test]"), runs)).kind).toBe("pass");
    expect((await decide(pull("version: 1\nrequired_ci_checks: [test, lint]"), runs)).kind).toBe("pending");
    expect(store.revisions).toHaveLength(2);
  });

  it("AC-138: an invalid file blocks with its reason, even over evidence that passed", async () => {
    const store = new MemoryLedgerStore();
    const decide = ledgerDecider(store, ref, policyFromTrusted([{ appId: CI, name: "verify" }]));
    const verdict = await decide(pull("version: 1\nhuman_signof: true"), [ciRun("verify", 1, new Date(0))]);
    expect(verdict.kind).toBe("fail");
    expect(verdict.summary).toContain('unknown key "human_signof" in the file');
  });

  it("AC-138: the ledger records the invalid file as its own failed revision, and a repaired file starts over", async () => {
    const store = new MemoryLedgerStore();
    const decide = ledgerDecider(store, ref, policyFromTrusted([{ appId: CI, name: "verify" }]));
    const good = pull("version: 1");
    const runs = [ciRun("verify", 1, new Date(0))];
    expect((await decide(good, runs)).kind).toBe("pass");
    await decide(pull("version: 2"), runs);
    expect(store.decisions.at(-1)).toMatchObject({ decision: "fail" });
    expect((await store.snapshot(store.revisions[0].id)).current).toBe(false);
    const count = store.decisions.length;
    await decide(pull("version: 2"), runs); // deciding again adds nothing
    expect(store.decisions).toHaveLength(count);
    expect((await decide(good, runs)).kind).toBe("pending"); // the old run can't count for the repaired policy
    expect((await decide(good, [...runs, ciRun("verify", 2, new Date(Date.now() + 60_000))])).kind).toBe("pass");
  });

  it("AC-142: no model is paid for when the file is invalid, and the job still runs once it is repaired", async () => {
    const store = new MemoryLedgerStore();
    let called = 0;
    const model = { async complete() { called++; return { text: '{"verdict":"pass","summary":"ok","findings":[]}', usage: { inputTokens: 10, outputTokens: 10 } }; } };
    // The reviewed demo commits have an author even without a file, so only the invalid file can stop the calls.
    const demo = { baseRepoId: 1489968744, baseSha: "f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23", headSha: "6d3646e373431fa9f97ab1643530245ee70935fa" };
    await ledgerDecider(store, ref, server)(pull("version: 1", demo), []);
    let current = pull("version: 2", demo);
    const run = (at: Date) => runReviewJobs({ store, log: () => {}, reviews: { ...reviews, model }, github: async () => ({ getPull: async () => current, compareDiff: async () => "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n" }) }, { now: () => at });
    const t0 = new Date();
    expect((await run(t0)).deferred).toHaveLength(1);
    expect(called).toBe(0);
    expect(store.reviewJobs[0]).toMatchObject({ status: "pending", attempts: 0, lastError: ".limpid.yml on the base branch is invalid" });
    current = pull("version: 1", demo);
    expect((await run(new Date(t0.getTime() + 5 * 60_000))).reviewed).toHaveLength(1);
    expect(called).toBe(2);
  });

  it.each([
    ["version: 1\nauthor: human", 2, "pass"],
    ["version: 1\nauthor: openai", 2, "pass"],
    ["version: 1\nauthor: human\nmodel_reviews: {min_distinct_families: 3}", 0, "pending"], // three can't be reached with two
    ["version: 1\nauthor: qwen", 0, "pending"], // only one independent family is left, so none is paid for
    [null, 0, "pending"],
    ["version: 1\nauthor: skynet", 0, "fail"],
  ])("AC-139: with %j, %i models are called and the gate is %s", async (file, calls, kind) => {
    const store = new MemoryLedgerStore();
    let called = 0;
    const model = { async complete() { called++; return { text: '{"verdict":"pass","summary":"ok","findings":[]}', usage: { inputTokens: 10, outputTokens: 10 } }; } };
    const decide = ledgerDecider(store, ref, server);
    const snapshot = pull("version: 1\nauthor: human");
    const current = pull(file);
    const run = [ciRun("verify", 1, new Date(Date.now() + 60_000))];
    if (file !== null && kind === "fail") await decide(snapshot, run); // an earlier valid file queued a review
    else await decide(current, run);
    await runReviewJobs({ store, reviews: { ...reviews, model }, github: async () => ({ getPull: async () => current, compareDiff: async () => "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n" }) });
    expect(called).toBe(calls);
    expect((await decide(current, run)).kind).toBe(kind);
  });
});

describe("readBranchFile", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("AC-143: stops downloading an oversized file, and the parser refuses what it got", async () => {
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(c) { sent++; c.enqueue(new TextEncoder().encode("version: 1 ".padEnd(8_192, " "))); },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal("fetch", async () => new Response(body));
    const text = await readBranchFile("t", "acme", "demo", ".limpid.yml", "main", MAX_POLICY_BYTES);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(6);
    expect(parseRepoPolicy(text)).toMatchObject({ kind: "invalid", error: expect.stringContaining("larger than") });
  });

  it("AC-140: reads the branch by its full ref; only a 404 means no file, any other error throws", async () => {
    const answers = [new Response("version: 1"), new Response("{}", { status: 404 }), new Response('{"message":"boom"}', { status: 500 })];
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => (urls.push(url), answers.shift()!));
    expect(await readBranchFile("t", "acme", "demo", ".limpid.yml", "release/1&x", 100)).toBe("version: 1");
    expect(urls[0]).toBe("https://api.github.com/repos/acme/demo/contents/.limpid.yml?ref=refs%2Fheads%2Frelease%2F1%26x");
    expect(await readBranchFile("t", "acme", "demo", ".limpid.yml", "main", 100)).toBeNull();
    await expect(readBranchFile("t", "acme", "demo", ".limpid.yml", "main", 100)).rejects.toThrow(/500 boom/);
  });
});
