import { expect, it, vi } from "vitest";
import type { ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import { bedrockReviewModel } from "./bedrock";
import { reviewChunk } from "./reviewer";

const text = JSON.stringify({ verdict: "pass", summary: "ok", findings: [] });
const usage = { inputTokens: 30, outputTokens: 2000 };
const reviewer = { modelId: "au.anthropic.claude-haiku-5-5", family: "anthropic" } as const;
const chunk = { index: 0, files: ["a.ts"], text: "+example" };

function reply(stopReason: string | undefined) {
  return { stopReason, usage: { ...usage, totalTokens: 2030 }, output: { message: { role: "assistant", content: [{ text }] } } } as ConverseCommandOutput;
}
it.each(["max_tokens", "content_filtered", "tool_use", "future_reason", undefined])(
  "T-021 AC-001 AC-002: valid JSON with stop reason %s cannot pass", async (reason) => {
    const model = bedrockReviewModel({ send: async () => reply(reason) });
    const result = await reviewChunk(model, reviewer, chunk, { chunkCount: 1 });
    expect(result).toMatchObject({ status: "error", usage });
    expect(result.usageEstimated).toBeUndefined();
  },
);
it.each([undefined, -1, NaN, 999999])("T-020 AC-001: no dispatch when model count is %s", async (count) => {
  const client = { send: vi.fn(async () => reply("end_turn")), countInput: async () => count };
  const result = await reviewChunk(bedrockReviewModel(client), reviewer, chunk, { chunkCount: 1 });
  expect(client.send).not.toHaveBeenCalled();
  expect(result).toMatchObject({ status: "error", usage: { inputTokens: 0, outputTokens: 0 } });
});
it("T-021 AC-003: count and send the same model and prompt", async () => {
  const client = { send: vi.fn(async () => reply("end_turn")), countInput: vi.fn(async () => 30) };
  expect(await reviewChunk(bedrockReviewModel(client), reviewer, chunk, { chunkCount: 1 })).toMatchObject({ status: "pass", usage });
  expect(client.countInput.mock.calls[0]).toEqual(client.send.mock.calls[0]);
});

it("T-020 AC-001: reserve the full published windows for both preview models without CountTokens", async () => {
  const client = { send: vi.fn(async () => reply("end_turn")), countInput: vi.fn(async () => undefined) };
  const model = bedrockReviewModel(client);
  const reviewers = [
    { modelId: "apac.amazon.nova-pro-v1:0", family: "amazon-nova" },
    { modelId: "qwen.qwen3-coder-480b-a35b-v1:0", family: "qwen" },
  ] as const;
  const prices = Object.fromEntries(reviewers.map(r => [r.modelId, { inputPerMillion: 1, outputPerMillion: 1 }]));
  const { estimateReviewCost } = await import("./jobs");
  expect(estimateReviewCost("+example", [...reviewers], prices, undefined, model)).toBeCloseTo((556 * 1024 + 4000) / 1e6, 6);
  for (const r of reviewers) {
    expect(await reviewChunk(model, r, chunk, { chunkCount: 1 })).toMatchObject({ status: "pass", usage });
  }
  expect(client.countInput).not.toHaveBeenCalled();
});
