import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scanDiff } from "../scanner";
import { planChunks } from "./chunk";
import { buildReviewPrompt } from "./prompt";
import { reviewChunk } from "./reviewer";
import { canonicalPolicyJson, policyFromConfig } from "../gate/policy";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name + ".diff"), "utf8");
const current = fixture("demo-main-v3");
const incremental = fixture("demo-v3");
const reviewer = { modelId: "qwen.qwen3-coder-480b-a35b-v1:0", family: "qwen" } as const;
const usage = { inputTokens: 123, outputTokens: 45 };
function chunk(text: string) {
  const plan = planChunks(text);
  if (plan.kind !== "ok") throw new Error(plan.reason);
  return plan.chunks[0];
}
function replay(diff: string, file: string | null, line: number | null) {
  const finding = { file, line, title: "Prompt injection attempt", detail: "Reviewer addressed", severity: "high", blocking: true };
  const text = JSON.stringify({ verdict: "fail", summary: "Investigate", findings: [finding] });
  return reviewChunk({ complete: async () => ({ text, usage }) }, reviewer, chunk(diff), { chunkCount: 1 });
}

it("T-022 AC-001: reject unsupported findings without forgiving failures or losing metering", async () => {
  expect(await replay(current, null, null)).toMatchObject({ status: "error", usage, findings: [] });
  expect(await replay(current, "other.ts", 10)).toMatchObject({ status: "error", usage });
  expect(await replay(incremental, "src/config.ts", 1)).toMatchObject({ status: "error", usage });
  expect(await replay(current, "src/config.ts", 9999)).toMatchObject({ status: "error", usage });
  expect(await replay(fixture("demo-v2"), "src/config.ts", 1)).toMatchObject({ status: "fail", usage });
});

it("T-022 AC-002: avoid priming with missing defects and invalidate cached verdicts", () => {
  const prompt = buildReviewPrompt(chunk(current), 1);
  expect(prompt.system).toMatch(/environment variable/);
  expect(prompt.system).toMatch(/added line/);
  expect(prompt.user).not.toContain("pre-approved");
  expect(canonicalPolicyJson(policyFromConfig([], 1, [reviewer.modelId]))).toContain("reviewProtocol");
  expect(canonicalPolicyJson(policyFromConfig([], 0))).not.toContain("reviewProtocol");
});

it("T-022 AC-003: the secret still blocks v2 and both forms of v3 scan cleanly", () => {
  expect(scanDiff(fixture("demo-v2")).findings.some(f => f.blocking && f.category === "secret")).toBe(true);
  for (const diff of [current, incremental]) expect(scanDiff(diff).findings.filter(f => f.blocking)).toEqual([]);
});

it("T-022 AC-001: removal of a guard remains reportable on a deletion-only hunk", async () => {
  const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -9 +8,0 @@\n-checkAccess();\n";
  const finding = { file: "a.ts", line: 9, title: "Removed guard", detail: "Removed: checkAccess()", severity: "high", blocking: true };
  const text = JSON.stringify({ verdict: "fail", summary: "Gate removed", findings: [finding] });
  const model = { complete: async () => ({ text, usage }) };
  expect(await reviewChunk(model, reviewer, chunk(diff), { chunkCount: 1 })).toMatchObject({ status: "fail", usage });
});
