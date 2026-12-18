import { expect, it } from "vitest";
import { MemoryLedgerStore } from "../ledger/store";

it("T-020 AC-002 AC-003 AC-004 AC-005: charge once, freeze only the affected day and installation", async () => {
  const store = new MemoryLedgerStore();
  const { revisionId } = await store.syncRevision({
    githubInstallationId: 42, accountLogin: "example", githubRepoId: 1, fullName: "example/demo",
    prNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), policyVersion: "sha256:" + "c".repeat(64),
  });
  await store.enqueueReview(revisionId);
  const [job] = await store.takeReviewJobs(new Date(100), new Date(200), 1);
  const day = "2026-12-18";
  const reserve = () => store.reserveJobBudget(job, day, 0.1, 1);
  const id = (await reserve())!;
  const settle = () => store.settleJobSpend(job.id, id, 0.11);
  expect(await Promise.all([settle(), settle()])).toEqual([true, false]);
  expect(await reserve()).toBeNull();
  expect(store.spend.get(job.installationId + ":" + day)).toMatchObject({ costUsd: 0.11, reservedUsd: 0, reviews: 1 });
  expect(await store.reserveReviewBudget(job.installationId + 1, day, 0.1, 1)).toBe(true);
  const next = (await store.reserveJobBudget(job, "2026-12-19", 0.1, 1))!;
  expect(await store.settleJobSpend(job.id, next, 0.1)).toBe(true);
  expect(await store.reserveJobBudget(job, "2026-12-19", 0.1, 1)).toBeTruthy();
});

it("T-020 AC-003: an evidence write error cannot hide an overrun under the aggregate reservation", async () => {
  const { runReviewJobs } = await import("./jobs");
  const store = new MemoryLedgerStore();
  const { revisionId } = await store.syncRevision({
    githubInstallationId: 42, accountLogin: "example", githubRepoId: 1, fullName: "example/demo",
    prNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), policyVersion: "sha256:" + "c".repeat(64),
  });
  await store.enqueueReview(revisionId);
  const finish = store.finishAttempt.bind(store);
  store.finishAttempt = async (id, result) => {
    if (result.costUsd) throw new Error("unavailable");
    return finish(id, result);
  };
  const price = { inputPerMillion: 1, outputPerMillion: 1 };
  await runReviewJobs({
    store, github: async () => ({ compareDiff: async () => "+example" }),
    reviews: {
      dailyCapUsd: 1, prices: { a: price, b: price },
      reviewers: [{ modelId: "a", family: "qwen" }, { modelId: "b", family: "amazon-nova" }],
      model: {
        inputCeiling: () => 5000,
        async complete({ modelId }) {
          return { text: "{}", usage: { inputTokens: modelId === "a" ? 5100 : 100, outputTokens: 1 } };
        },
      },
    },
  });
  expect([...store.spend.values()]).toMatchObject([{ costUsd: 0.005202, overage: true, reservedUsd: 0 }]);
});

it("T-020 AC-002: reservation matches the sum of individually rounded fallback charges", async () => {
  const { estimateReviewCost } = await import("./jobs");
  const reviewers = [{ modelId: "a", family: "qwen" }, { modelId: "b", family: "amazon-nova" }] as const;
  const price = { inputPerMillion: 24.69132, outputPerMillion: 0 };
  const model = { inputCeiling: () => 5000, complete: async () => { throw new Error("not invoked"); } };
  const estimate = (ids: typeof reviewers[number][]) => estimateReviewCost("+example", ids, { a: price, b: price }, undefined, model);
  expect(estimate([...reviewers])).toBe(0.246914);
  expect(estimate([...reviewers])).toBe(estimate([reviewers[0]]) + estimate([reviewers[1]]));
});
