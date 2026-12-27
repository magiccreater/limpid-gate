import { expect, it } from "vitest";
import { cachedDashboard, gateStages, independentPasses, dashboard, project, recorded, total, type Repo } from "./data";

const check = {
  id: 5,
  kind: "model_review",
  model_id: "apac.amazon.nova-pro-v1:0",
  source: "private",
  producer_app_id: null,
  counts: true,
  status: "fail",
  attempt_num: 1,
  cost_usd: 0.001654,
  blocking_count: 0,
  completed_at: "2026-12-14T03:00:00Z",
};
const rev = {
  id: 1,
  head_sha: "1f1d424a1addd58eb05ff05f771cc42618cf2b2c",
  base_sha: "f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23",
  created_at: "2026-12-14T02:12:55Z",
  evidence: [check],
  signoffs: [{ signed_at: "2026-12-14T03:05:00Z" }],
  gate_decisions: [{ decision: "pass", evaluated_at: "2026-12-14T02:50:00Z" }],
};
const pull = { number: 6, current_revision_id: 1, revisions: [rev] };
const repo: Repo = { github_repo_id: 1489968744, full_name: "magiccreater/limpid-gate-demo", pull_requests: [pull] };

it("AC-111 discards unrelated repositories, PRs and unreviewed heads and never returns raw strings", () => {
  expect(project([{ ...repo, github_repo_id: 1 }])).toEqual([]);
  expect(project([{ ...repo, full_name: "other/private" }])).toEqual([]);
  expect(project([{ ...repo, pull_requests: [{ ...pull, number: 99 }] }])).toEqual([]);
  expect(
    project([{ ...repo, pull_requests: [{ ...pull, revisions: [{ ...rev, head_sha: "a".repeat(40) }] }] }]),
  ).toEqual([]);
  expect(JSON.stringify(project([repo]))).not.toContain("private");
  expect(() => project([repo, repo])).toThrow();
  expect(() =>
    project([
      { ...repo, pull_requests: [{ ...pull, revisions: [{ ...rev, evidence: [{ ...check, status: "private" }] }] }] },
    ]),
  ).toThrow();
});

it("AC-112 distinguishes empty results, offline recordings and read failures", async () => {
  expect(await dashboard()).toMatchObject({ source: "recorded" });
  expect(await dashboard(async () => [])).toEqual({ source: "ledger", pulls: [] });
  expect(
    await dashboard(async () => {
      throw new Error("sensitive");
    }),
  ).toEqual({ source: "unavailable", pulls: recorded });
});

it("AC-113 isolates sign-offs and marks superseded or late attempts stale", () => {
  const current = {
    ...rev,
    id: 2,
    signoffs: [],
    evidence: [
      check,
      { ...check, id: 6, attempt_num: 2, status: "running", completed_at: null },
      { ...check, id: 7, attempt_num: 3, counts: false },
    ],
  };
  const [pr] = project([{ ...repo, pull_requests: [{ ...pull, current_revision_id: 2, revisions: [rev, current] }] }]);
  expect(pr.revisions[0]).toMatchObject({ current: true, signed: false, decision: "pending" });
  expect(pr.revisions[0].checks.filter((c) => !c.stale).map((c) => c.attempt)).toEqual([2]);
  expect(pr.revisions[1]).toMatchObject({ current: false, signed: true, checks: [{ stale: true }] });
  expect(project([repo])[0].revisions[0].decision).toBe("pending");
});

it("AC-114 totals recorded evidence in microdollars without merging PRs", () => {
  expect(recorded.map((pr) => total(pr.revisions[0].checks))).toEqual([3388, 3547]);
  expect(recorded[0].revisions[0].checks.filter((c) => c.kind === "model_review").map((c) => c.blocks)).toEqual([0, 2]);
});

it("AC-113 retains the last verdict separately when evidence changes within a millisecond", () => {
  const later = {
    ...rev,
    signoffs: [],
    gate_decisions: [{ decision: "pass", evaluated_at: "2026-12-14T03:00:00.000100Z" }],
    evidence: [{ ...check, completed_at: "2026-12-14T03:00:00.000101Z" }],
  };
  const [result] = project([{ ...repo, pull_requests: [{ ...pull, revisions: [later] }] }]);
  expect(result.revisions[0]).toMatchObject({ decision: "pending", lastDecision: "pass" });
});

it("AC-114 only counts two eligible current families with no blocking findings", () => {
  const pass = { ...recorded[0].revisions[0].checks[2], status: "pass" as const, family: "amazon-nova" };
  const other = { ...pass, family: "qwen" };
  expect(
    independentPasses([pass, pass, { ...pass, family: "openai" }, { ...other, blocks: 1 }, { ...other, stale: true }]),
  ).toBe(1);
  expect(independentPasses([pass, other])).toBe(2);
});

it("T-024 projects demo PR #7 (codex/v4) only for its reviewed head commit", () => {
  const v4Rev = { ...rev, id: 10, head_sha: "6d3646e373431fa9f97ab1643530245ee70935fa" };
  const v4Pull = { number: 7, current_revision_id: 10, revisions: [v4Rev] };
  const [projected] = project([{ ...repo, pull_requests: [v4Pull] }]);
  expect(projected).toMatchObject({ number: 7, branch: "codex/v4", head: v4Rev.head_sha });
  expect(
    project([{ ...repo, pull_requests: [{ ...v4Pull, revisions: [{ ...v4Rev, head_sha: "b".repeat(40) }] }] }]),
  ).toEqual([]);
});

it("caches successful ledger reads for the TTL, deduplicates concurrent misses, and does not pin failures", async () => {
  let clock = 1_000;
  let calls = 0;
  const read = cachedDashboard(
    async () => {
      calls++;
      if (calls === 2) throw new Error("transient outage");
      return [repo];
    },
    20_000,
    () => clock,
  );
  const [first, concurrent] = await Promise.all([read(), read()]);
  expect(first.source).toBe("ledger");
  expect(concurrent).toEqual(first);
  expect(calls).toBe(1);

  clock += 19_999;
  expect((await read()).source).toBe("ledger");
  expect(calls).toBe(1);

  clock += 1;
  expect((await read()).source).toBe("unavailable");
  expect(calls).toBe(2);

  // Failure is not pinned for the TTL; the next request retries immediately.
  expect((await read()).source).toBe("ledger");
  expect(calls).toBe(3);
});

it("gateStages never marks a stage passed when blocking findings exist or quorum is unmet", () => {
  const ci = { ...recorded[0].revisions[0].checks[0], status: "pass" as const, blocks: 0 };
  const secretWithBlocker = { ...recorded[0].revisions[0].checks[1], status: "pass" as const, blocks: 1 };
  const nova = { ...recorded[0].revisions[0].checks[2], status: "pass" as const, blocks: 0, family: "amazon-nova" };
  const qwen = { ...recorded[0].revisions[0].checks[3], status: "pass" as const, blocks: 0, family: "qwen" };

  expect(
    gateStages({ current: true, signed: true, decision: "fail", time: null, checks: [ci, secretWithBlocker, nova, qwen] }),
  ).toEqual([
    ["CI checks", "pass"],
    ["Secret scan", "fail"],
    ["Model reviews", "pass"],
    ["Human sign-off", "pass"],
  ]);

  const cleanSecret = { ...secretWithBlocker, blocks: 0 };
  // With 3 required families and only 2 passing votes, Model reviews stays pending.
  expect(
    gateStages({ current: true, signed: false, decision: "pending", time: null, checks: [ci, cleanSecret, nova, qwen] }, 3),
  ).toEqual([
    ["CI checks", "pass"],
    ["Secret scan", "pass"],
    ["Model reviews", "pending"],
    ["Human sign-off", "pending"],
  ]);

  // Even with default threshold 2, never show all stages passed while the gate decision is still pending.
  expect(
    gateStages({ current: true, signed: true, decision: "pending", time: null, checks: [ci, cleanSecret, nova, qwen] }),
  ).toEqual([
    ["CI checks", "pass"],
    ["Secret scan", "pass"],
    ["Model reviews", "pending"],
    ["Human sign-off", "pass"],
  ]);
});
