import { expect, it } from "vitest";
import { independentPasses, dashboard, project, recorded, total, type Repo } from "./data";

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
  expect(project([{ ...repo, pull_requests: [{ ...pull, number: 7 }] }])).toEqual([]);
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
