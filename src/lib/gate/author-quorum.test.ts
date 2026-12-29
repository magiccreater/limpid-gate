import { expect, it } from "vitest";
import type { Evidence, GatePolicy, ModelFamily } from "../contracts";
import { gatePolicyFor } from "../github/webhook-handler";
import { MemoryLedgerStore } from "../ledger/store";
import { evaluateGate } from "./evaluate";
import { ledgerDecider } from "./ledger-decider";
import { policyFromConfig, policyVersion } from "./policy";
import type { PullSnapshot } from "./reconcile";

const demo: PullSnapshot = {
  number: 7, state: "open", isFork: false, baseRepoId: 1489968744,
  baseSha: "f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23",
  headSha: "6d3646e373431fa9f97ab1643530245ee70935fa",
};
const nova = "apac.amazon.nova-pro-v1:0";
const qwen = "qwen.qwen3-coder-480b-a35b-v1:0";
const author = "global.openai.gpt-6.2-sol";
const models = [
  { modelId: nova, family: "amazon-nova" },
  { modelId: qwen, family: "qwen" },
] as const;
const policy = gatePolicyFor([], { reviewers: [...models], prices: {}, dailyCapUsd: 1 });

async function reconcile(pull: PullSnapshot) {
  const store = new MemoryLedgerStore();
  const decide = ledgerDecider(store, { owner: "magiccreater", repo: "limpid-gate-demo", githubInstallationId: 42 }, policy);
  const first = await decide(pull, []);
  expect(first.kind).toBe("pending");
  const id = store.revisions[0].id;
  const scan = await store.startAttempt(id, "secret_scan", "limpid-scanner");
  await store.finishAttempt(scan.evidenceId, { status: "pass", blockingCount: 0, findings: [] });
  // T-027: the server policy also requires the weak-crypto scan.
  const crypto = await store.startAttempt(id, "pattern_scan", "limpid-crypto");
  await store.finishAttempt(crypto.evidenceId, { status: "pass", blockingCount: 0, findings: [] });
  for (const r of models) {
    const entry = await store.startAttempt(id, "model_review", r.family, r.modelId);
    await store.finishAttempt(entry.evidenceId, { status: "pass", blockingCount: 0, findings: [] });
  }
  return decide(pull, []);
}

it("AC-091 accepts only a trusted repo, base and head even with two passing reviews", async () => {
  expect((await reconcile(demo)).kind).toBe("pass");
  for (const change of [{ baseRepoId: 42 }, { baseSha: "a".repeat(40) }, { headSha: "b".repeat(40) }, { isFork: true }]) {
    expect(await reconcile({ ...demo, ...change })).toMatchObject({ kind: "pending", summary: expect.stringMatching(/authorship unverified/i) });
  }
});

function vote(modelId: string, modelFamily: ModelFamily): Evidence {
  return { kind: "model_review", producerAppId: null, source: modelId, modelId, modelFamily, counts: true,
    status: "pass", attemptNum: 1, blockingCount: 0 };
}
const assess = (votes: Evidence[], min = 2) => {
  const p: GatePolicy = { ...policy, secretScan: "off", weakCrypto: "off", minModelFamilies: min, authorFamily: "openai", reviewerModels: votes.map(v => v.modelId!) };
  return evaluateGate({ policy: p, evidence: votes, signedOff: true }).decision;
};
it("AC-092 rejects aliases, mislabelled author votes, unknown IDs and a lone reviewer", () => {
  const a = vote(nova, "amazon-nova");
  expect(assess([a, vote("us.amazon.nova-lite-v1:0", "qwen")])).toBe("pending");
  expect(assess([a, vote(author, "anthropic")])).toBe("pending");
  expect(assess([a, vote("unknown", "qwen")])).toBe("pending");
  expect(assess([a], 1)).toBe("pending");
});
it("AC-093 two independent families pass only without blockers or missing attempts", () => {
  const votes = [vote(nova, "amazon-nova"), vote(qwen, "qwen")];
  expect(assess(votes)).toBe("pass");
  expect(assess([...votes, { ...vote(author, "openai"), blockingCount: 1 }])).toBe("fail");
  expect(assess([...votes, { ...votes[0], status: "pending", attemptNum: 2 }])).toBe("pending");
});
it("AC-094 author trust changes the policy version while CI-only policies stay stable", () => {
  const trusted = { ...policy, authorFamily: "openai" as const };
  expect(policyVersion(trusted)).not.toBe(policyVersion(policy));
  expect(policyVersion(policy)).not.toBe(policyVersion(policyFromConfig([], 2, [nova, qwen])));
  expect(policyVersion(gatePolicyFor([]))).toBe(policyVersion(policyFromConfig([], 0)));
});

it("AC-095 scans blocked revisions without paying for ineligible models", async () => {
  const { reviewConfig } = await import("../server/deps");
  const { runReviewJobs } = await import("../review/jobs");
  const self = { family: "openai" as const, modelId: author };
  const price = { inputPerMillion: 1, outputPerMillion: 1 };
  for (const { pull, configured, expected } of [
    { pull: { ...demo, baseRepoId: 42 }, configured: models, expected: [] },
    { pull: demo, configured: [self, models[0]], expected: [] },
    { pull: demo, configured: [self, ...models], expected: [nova, qwen] },
  ]) {
    const store = new MemoryLedgerStore();
    const calls: string[] = [];
    const reviews = reviewConfig({
      LIMPID_REVIEWER_MODELS: configured.map(r => r.modelId).join(","),
      LIMPID_MODEL_PRICES: JSON.stringify({ [nova]: price, [qwen]: price, [author]: price }),
    });
    reviews.model = { async complete({ modelId }) {
      calls.push(modelId);
      return { text: JSON.stringify({ verdict: "pass", findings: [], summary: "ok" }), usage: { inputTokens: 100, outputTokens: 10 } };
    } };
    const decide = ledgerDecider(store, { owner: "magiccreater", repo: "limpid-gate-demo", githubInstallationId: 42 }, gatePolicyFor([], reviews));
    await decide(pull, []);
    await runReviewJobs({ store, reviews, github: async () => ({
      getPull: async () => pull,
      compareDiff: async () => "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n",
    }) });
    expect(calls.sort()).toEqual(expected);
    const snapshot = await store.snapshot(store.revisions[0].id);
    expect(snapshot.evidence.find(e => e.kind === "secret_scan")?.status).toBe("pass");
    expect((await decide(pull, [])).kind).toBe(expected.length ? "pass" : "pending");
    if (!expected.length) expect(store.spend.size).toBe(0);
  }
});
