import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateGate } from "../gate/evaluate";
import { modelFamilyOf } from "../models/registry";
import { MemoryLedgerStore } from "../ledger/store";
import { reviewConfig } from "../server/deps";
import { resolveReviewers } from "./allowlist";
import type { PriceTable } from "./cost";
import { openRouterReviewModel } from "./openrouter";
import { reviewChunk } from "./reviewer";
import { runModelReviews } from "./run";

const V3 = readFileSync(join(__dirname, "fixtures", "demo-v3.diff"), "utf8");
const NOVA = "openrouter/amazon/nova-pro-v1";
const QWEN = "openrouter/qwen/qwen3-coder";
const BEDROCK_NOVA = "apac.amazon.nova-pro-v1:0";
const PRICES: PriceTable = { [NOVA]: { inputPerMillion: 0.8, outputPerMillion: 3.2 }, [QWEN]: { inputPerMillion: 0.3, outputPerMillion: 1 }, [BEDROCK_NOVA]: { inputPerMillion: 0.8, outputPerMillion: 3.2 } };
const KEY = ["test", "key"].join("-");
const PASS = JSON.stringify({ verdict: "pass", summary: "ok", findings: [] });
const chunk = { index: 0, files: ["src/config.ts"], text: V3 };

const answer = (change: Record<string, unknown> = {}) => ({
  model: "amazon/nova-pro-v1",
  choices: [{ finish_reason: "stop", message: { content: PASS } }],
  usage: { prompt_tokens: 1_200, completion_tokens: 80 },
  ...change,
});
const reply = (body: unknown, status = 200) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
const review = (send: typeof fetch) => reviewChunk(openRouterReviewModel(KEY, PRICES, send), { modelId: NOVA, family: "amazon-nova" }, chunk, { chunkCount: 1 });

afterEach(() => vi.unstubAllGlobals());

describe("OpenRouter reviewers (T-026)", () => {
  it("test_ac_260: pins one no-retention host at our metered price and never shortens the prompt", async () => {
    const send = reply(answer());
    expect(await review(send)).toMatchObject({ status: "pass", usage: { inputTokens: 1_200, outputTokens: 80 } });
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init).toMatchObject({ redirect: "error", headers: { authorization: `Bearer ${KEY}` } });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: "amazon/nova-pro-v1",
      max_tokens: 2_000,
      provider: { only: ["amazon-bedrock"], allow_fallbacks: false, data_collection: "deny", zdr: true, max_price: { prompt: 0.8, completion: 3.2 } },
      plugins: [{ id: "context-compression", enabled: false }],
    });
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(String(init?.body)).not.toContain(KEY);
  });

  it.each([
    ["cut off", { choices: [{ finish_reason: "length", message: { content: PASS } }] }],
    ["filtered", { choices: [{ finish_reason: "content_filter", message: { content: PASS } }] }],
    ["an error on the choice", { choices: [{ finish_reason: "stop", error: { code: 502 }, message: { content: PASS } }] }],
    ["an error in a 200 body", { error: { code: 502 } }],
    ["no choice", { choices: [] }],
    ["another vendor's model", { model: "qwen/qwen3-coder" }],
    ["another model from the same vendor", { model: "amazon/nova-lite-v1" }],
    ["no model name", { model: undefined }],
    ["no text", { choices: [{ finish_reason: "stop", message: { content: null } }] }],
    ["not a verdict", { choices: [{ finish_reason: "stop", message: { content: "Looks good!" } }] }],
  ])("test_ac_261: %s is an error, metered at its real usage", async (_name, change) => {
    expect(await review(reply(answer(change)))).toMatchObject({ status: "error", usage: { inputTokens: 1_200, outputTokens: 80 } });
  });

  it("test_ac_261: accepts Qwen3 Coder under its alias and its dated name, but not a sibling model", async () => {
    for (const [model, status] of [["qwen/qwen3-coder", "pass"], ["qwen/qwen3-coder-480b-a35b-07-25", "pass"], ["qwen/qwen3-coder-next", "error"]]) {
      const client = openRouterReviewModel(KEY, PRICES, reply(answer({ model })));
      expect((await reviewChunk(client, { modelId: QWEN, family: "qwen" }, chunk, { chunkCount: 1 })).status).toBe(status);
    }
  });

  it("test_ac_261: a reply without valid usage is refused and metered at its bound", async () => {
    for (const usage of [undefined, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: 1 }]) {
      const result = await review(reply(answer({ usage })));
      expect(result).toMatchObject({ status: "error", usageEstimated: true });
      expect(result.usage.inputTokens).toBe(300 * 1024);
    }
  });

  it("test_ac_262: a refusal records only the status; a bad key or empty balance costs nothing", async () => {
    for (const status of [401, 402]) {
      const result = await review(reply({ error: { message: "private text" } }, status));
      expect(result).toMatchObject({ status: "error", usage: { inputTokens: 0, outputTokens: 0 }, error: `OpenRouter refused the review (HTTP ${status})` });
    }
    const busy = await review(reply({ error: { message: "private text" } }, 503));
    expect(busy).toMatchObject({ status: "error", usageEstimated: true });
    expect(JSON.stringify(busy)).not.toContain("private text");
  });

  it("test_ac_263: the ids are known families, and one family can't review through both services", () => {
    expect([NOVA, QWEN].map(modelFamilyOf)).toEqual(["amazon-nova", "qwen"]);
    expect(modelFamilyOf("openrouter/amazon/other")).toBeNull();
    expect(modelFamilyOf("openrouter/anthropic.claude-sonnet-5-5")).toBeNull();
    expect(resolveReviewers([NOVA, QWEN], PRICES)).toHaveLength(2);
    expect(() => resolveReviewers([NOVA, BEDROCK_NOVA], PRICES)).toThrow(/both amazon-nova/);
  });

  it("test_ac_264: used only when named, only with a key, and never as an automatic fallback", async () => {
    const send = reply(answer());
    vi.stubGlobal("fetch", send);
    const bedrock = vi.fn(async () => { throw new Error("Bedrock refused"); });
    const make = () => ({ send: bedrock });
    const env = { LIMPID_MODEL_PRICES: JSON.stringify(PRICES), BEDROCK_REGION: "ap-southeast-2", OPENROUTER_API_KEY: KEY };
    const request = { system: "s", user: "u", maxOutputTokens: 10, signal: new AbortController().signal };

    const viaBedrock = reviewConfig({ ...env, LIMPID_REVIEWER_MODELS: BEDROCK_NOVA }, make);
    await expect(viaBedrock.model!.complete({ ...request, modelId: BEDROCK_NOVA })).rejects.toThrow("Bedrock refused");
    expect(send).not.toHaveBeenCalled();

    const viaOpenRouter = reviewConfig({ ...env, BEDROCK_REGION: undefined, LIMPID_REVIEWER_MODELS: `${NOVA},${QWEN}` }, make);
    expect(viaOpenRouter.model!.inputCeiling!(QWEN)).toBe(256 * 1024);
    expect((await viaOpenRouter.model!.complete({ ...request, modelId: NOVA })).text).toBe(PASS);
    expect(bedrock).toHaveBeenCalledTimes(1);

    expect(reviewConfig({ ...env, OPENROUTER_API_KEY: "", LIMPID_REVIEWER_MODELS: `${NOVA},${QWEN}` }, make).model).toBeUndefined();
    expect(reviewConfig({ ...env, OPENROUTER_API_KEY: "", LIMPID_REVIEWER_MODELS: `${BEDROCK_NOVA},${QWEN}` }, make).model).toBeUndefined();
  });

  it("test_ac_265: two families passing through OpenRouter meet the quorum; one failing does not", async () => {
    const reviewers = resolveReviewers([NOVA, QWEN], PRICES);
    const run = async (qwenStatus: number) => {
      const send = vi.fn<typeof fetch>(async (_url, init) => {
        const { model } = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(answer({ model })), { status: model.startsWith("qwen/") ? qwenStatus : 200 });
      });
      const store = new MemoryLedgerStore();
      const { revisionId } = await store.syncRevision({
        githubInstallationId: 1, accountLogin: "acme", githubRepoId: 2, fullName: "acme/demo", prNumber: 1,
        headSha: "a".repeat(40), baseSha: "b".repeat(40), policyVersion: "test",
      });
      await runModelReviews({ ledger: store, revisionId, diff: V3, reviewers, model: openRouterReviewModel(KEY, PRICES, send), prices: PRICES, deadline: Date.now() + 10_000 });
      const { evidence } = await store.snapshot(revisionId);
      return evaluateGate({ policy: { requiredCiChecks: [], secretScan: "off", patternScan: "off", minModelFamilies: 2, authorFamily: "anthropic", reviewerModels: [NOVA, QWEN], humanSignoff: false }, evidence, signedOff: false }).decision;
    };
    expect(await run(200)).toBe("pass");
    expect(await run(402)).toBe("fail");
  });
});
