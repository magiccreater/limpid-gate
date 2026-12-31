import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateGate } from "../gate/evaluate";
import { policyFromConfig, policyVersion } from "../gate/policy";
import { modelFamilyOf } from "../models/registry";
import { INVALID_REPLY, MemoryLedgerStore } from "../ledger/store";
import { reviewConfig } from "../server/deps";
import { parseReviewerIds, resolveReviewers, REVIEWER_ALLOW_LIST } from "./allowlist";
import { numberDiffLines } from "./chunk";
import type { PriceTable } from "./cost";
import { HOSTED_MODELS, hostedReviewModel } from "./hosted";
import { estimateReviewCost, runReviewJobs, UNAVAILABLE_RETRY_MS, type ReviewConfig } from "./jobs";
import { buildReviewPrompt } from "./prompt";
import { reviewChunk } from "./reviewer";
import { runModelReviews } from "./run";
import { candidatesOf } from "./types";

const V3 = readFileSync(join(__dirname, "fixtures", "demo-v3.diff"), "utf8");
const ULTRA = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";
const SUPER = "openrouter/nvidia/nemotron-3.5-super-vl:free";
const QWEN = "groq/qwen/qwen3.8-27b";
const BEDROCK_NOVA = "apac.amazon.nova-pro-v1:0";
const free = { inputPerMillion: 0, outputPerMillion: 0 };
const PRICES: PriceTable = { [ULTRA]: free, [SUPER]: free, [QWEN]: free, [BEDROCK_NOVA]: { inputPerMillion: 0.8, outputPerMillion: 3.2 } };
const KEYS = { OpenRouter: ["router", "key"].join("-"), Groq: ["groq", "key"].join("-") };
const PASS = JSON.stringify({ verdict: "pass", summary: "ok", findings: [] });
const FAIL = JSON.stringify({ verdict: "fail", summary: "bad", findings: [{ severity: "high", file: "a.ts", line: 1, title: "Bug", detail: "It breaks", blocking: true }] });
const DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+run();\n";
const chunk = { index: 0, files: ["src/config.ts"], text: V3 };

const answer = (change: Record<string, unknown> = {}) => ({
  model: "nvidia/nemotron-3-ultra-550b-a55b:free",
  choices: [{ finish_reason: "stop", message: { content: PASS } }],
  usage: { prompt_tokens: 1_200, completion_tokens: 80 },
  ...change,
});
const reply = (body: unknown, status = 200) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
const review = (send: typeof fetch) => reviewChunk(hostedReviewModel(KEYS, send), { modelId: ULTRA, family: "nvidia" }, chunk, { chunkCount: 1 });

/** Each service's model answers as told: a status, or the text of a 200 reply. Records the models asked, in order. */
function services(behaviour: Record<string, number | string | Error>) {
  const asked: string[] = [];
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const { model } = JSON.parse(String(init?.body));
    asked.push(model);
    const act = behaviour[model] ?? PASS;
    if (act instanceof Error) throw act;
    if (typeof act === "number") return new Response("{}", { status: act });
    return new Response(JSON.stringify(answer({ model, choices: [{ finish_reason: "stop", message: { content: act } }] })));
  });
  return { asked, send, behaviour };
}
const [ultra, backup, qwen] = [ULTRA, SUPER, QWEN].map((id) => id.slice(id.indexOf("/") + 1));
const reviewers = resolveReviewers([`${ULTRA}|${SUPER}`, QWEN], PRICES);
const revisionKey = { githubInstallationId: 1, accountLogin: "acme", githubRepoId: 2, fullName: "acme/demo", prNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), policyVersion: "test" };

async function gateAfter(behaviour: Record<string, number | string | Error>) {
  const service = services(behaviour);
  const store = new MemoryLedgerStore();
  const { revisionId } = await store.syncRevision(revisionKey);
  await runModelReviews({ ledger: store, revisionId, diff: DIFF, reviewers, model: hostedReviewModel(KEYS, service.send), prices: PRICES, deadline: Date.now() + 10_000 });
  const { evidence } = await store.snapshot(revisionId);
  const policy = { requiredCiChecks: [], secretScan: "off", patternScan: "off", minModelFamilies: 2, authorFamily: "openai", reviewerModels: reviewers.flatMap(candidatesOf), humanSignoff: false } as const;
  return {
    asked: service.asked,
    decision: evaluateGate({ policy: { ...policy, requiredCiChecks: [] }, evidence, signedOff: false }).decision,
    nvidia: evidence.filter((e) => e.source === "nvidia").map((e) => [e.modelId, e.attemptNum, e.status]),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("hosted reviewers (T-026)", () => {
  it("test_ac_260: OpenRouter is pinned to one host, pays nothing and never shortens the prompt", async () => {
    const send = reply(answer());
    expect(await review(send)).toMatchObject({ status: "pass", usage: { inputTokens: 1_200, outputTokens: 80 } });
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init).toMatchObject({ redirect: "error", headers: { authorization: `Bearer ${KEYS.OpenRouter}` } });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      model: "nvidia/nemotron-3-ultra-550b-a55b:free",
      max_tokens: 4_000,
      provider: { only: ["nvidia"], allow_fallbacks: false, max_price: { prompt: 0, completion: 0 } },
      plugins: [{ id: "context-compression", enabled: false }],
    });
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(String(init?.body)).not.toContain(KEYS.OpenRouter);
  });

  it("test_ac_260: Groq gets its own key and stays under the free plan's output limit", async () => {
    const send = reply(answer({ model: "qwen/qwen3.8-27b" }));
    expect((await reviewChunk(hostedReviewModel(KEYS, send), { modelId: QWEN, family: "qwen" }, chunk, { chunkCount: 1 })).status).toBe("pass");
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(init).toMatchObject({ headers: { authorization: `Bearer ${KEYS.Groq}` } });
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "qwen/qwen3.8-27b", max_completion_tokens: 900, response_format: { type: "json_schema" } });
  });

  it("test_ac_266: every hosted model is listed, and no OpenRouter request may cost money whatever price is configured", async () => {
    expect(HOSTED_MODELS).toEqual([ULTRA, SUPER, QWEN]);
    for (const id of HOSTED_MODELS) expect(REVIEWER_ALLOW_LIST).toContain(id);
    for (const id of HOSTED_MODELS.filter((m) => m.startsWith("openrouter/"))) {
      expect(id.endsWith(":free")).toBe(true);
      const send = reply(answer());
      await hostedReviewModel(KEYS, send).complete({ modelId: id, system: "s", user: "u", maxOutputTokens: 10, signal: new AbortController().signal });
      expect(JSON.parse(String(send.mock.calls[0][1]?.body)).provider).toMatchObject({ only: ["nvidia"], allow_fallbacks: false, max_price: { prompt: 0, completion: 0 } });
    }
  });

  it("test_ac_267: no hosted model may see private code", () => {
    for (const id of [...HOSTED_MODELS, "openrouter/other/model:free"]) expect(hostedReviewModel(KEYS).publicOnly!(id)).toBe(true);
  });

  it("test_ac_268: time and output are bounded, and every backup is reserved", async () => {
    vi.useFakeTimers();
    try {
      const pending = review(vi.fn<typeof fetch>(() => new Promise(() => {})));
      let done = false;
      void pending.then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(15_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ status: "error", unavailable: true, usage: { outputTokens: 4_000 }, usageEstimated: true });
    } finally {
      vi.useRealTimers();
    }
    expect(await review(reply(answer({ usage: { prompt_tokens: 1, completion_tokens: 4_001 } })))).toMatchObject({ status: "error", overage: true });
    const paid = { [ULTRA]: { inputPerMillion: 0, outputPerMillion: 1 }, [SUPER]: { inputPerMillion: 0, outputPerMillion: 1 } };
    expect(estimateReviewCost(V3, [{ modelId: ULTRA, family: "nvidia", backups: [SUPER] }], paid, undefined, hostedReviewModel(KEYS))).toBe(0.008);
  });

  it.each([
    ["cut off", { choices: [{ finish_reason: "length", message: { content: PASS } }] }],
    ["filtered", { choices: [{ finish_reason: "content_filter", message: { content: PASS } }] }],
    ["an error on the choice", { choices: [{ finish_reason: "stop", error: { code: 502 }, message: { content: PASS } }] }],
    ["an error in a 200 body", { error: { code: 502 } }],
    ["no choice", { choices: [] }],
    ["another vendor's model", { model: "qwen/qwen3.8-27b" }],
    ["another model from the same vendor", { model: "nvidia/nemotron-3.5-super-vl:free" }],
    ["no model name", { model: undefined }],
    ["no text", { choices: [{ finish_reason: "stop", message: { content: null } }] }],
    ["not a verdict", { choices: [{ finish_reason: "stop", message: { content: "Looks good!" } }] }],
  ])("test_ac_261: %s is an error, metered at its real usage, and not a missing answer", async (_name, change) => {
    const result = await review(reply(answer(change)));
    expect(result).toMatchObject({ status: "error", usage: { inputTokens: 1_200, outputTokens: 80 } });
    expect(result.unavailable).toBeUndefined();
  });

  it("test_ac_261: a reply without valid usage is refused and metered at its bound", async () => {
    for (const usage of [undefined, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: 1 }]) {
      const result = await review(reply(answer({ usage })));
      expect(result).toMatchObject({ status: "error", usageEstimated: true });
      expect(result.unavailable).toBeUndefined();
      expect(result.usage.inputTokens).toBe(1024 * 1024);
    }
  });

  it("test_ac_262: a refusal records only the status, and only a missing answer counts as unavailable", async () => {
    for (const [status, unavailable] of [[401, true], [402, true], [413, true], [429, true], [500, true], [503, true], [400, undefined], [422, undefined]] as const) {
      const result = await review(reply({ error: { message: "private text" } }, status));
      expect(result).toMatchObject({ status: "error", error: `OpenRouter refused the review (HTTP ${status})` });
      expect(result.unavailable).toBe(unavailable);
      expect(JSON.stringify(result)).not.toContain("private text");
    }
    expect(await review(vi.fn<typeof fetch>(async () => { throw new TypeError("private host"); }))).toMatchObject({ unavailable: true, error: "OpenRouter could not be reached" });
  });

  it("test_ac_263: only listed ids have a family", () => {
    expect(HOSTED_MODELS.map(modelFamilyOf)).toEqual(["nvidia", "nvidia", "qwen"]);
    for (const id of ["openrouter/nvidia/nemotron-3-ultra-550b-a55b", "groq/openai/gpt-oss-120b", "openrouter/anthropic.claude-sonnet-5-5", "groq/anthropic.claude-sonnet-5-5"]) expect(modelFamilyOf(id)).toBeNull();
  });

  it("test_ac_264: used only when named, and only when every named model has a key", async () => {
    const env = { LIMPID_MODEL_PRICES: JSON.stringify(PRICES), OPENROUTER_API_KEY: KEYS.OpenRouter, GROQ_API_KEY: KEYS.Groq, LIMPID_REVIEWER_MODELS: `${ULTRA}|${SUPER},${QWEN}` };
    const send = reply(answer());
    vi.stubGlobal("fetch", send);
    const bedrock = vi.fn(async () => { throw new Error("Bedrock refused"); });
    const request = { system: "s", user: "u", maxOutputTokens: 10, signal: new AbortController().signal };
    const viaBedrock = reviewConfig({ ...env, BEDROCK_REGION: "ap-southeast-2", LIMPID_REVIEWER_MODELS: BEDROCK_NOVA }, () => ({ send: bedrock }));
    await expect(viaBedrock.model!.complete({ ...request, modelId: BEDROCK_NOVA })).rejects.toThrow("Bedrock refused");
    expect(send).not.toHaveBeenCalled();
    expect(viaBedrock.model!.publicOnly!(BEDROCK_NOVA)).toBe(false);

    const hosted = reviewConfig(env);
    // The short form: same reviewers and backups, at no cost, without a price list.
    const short = reviewConfig({ ...env, LIMPID_REVIEWER_MODELS: " free ", LIMPID_MODEL_PRICES: undefined });
    expect(short.reviewers).toEqual(hosted.reviewers);
    expect([ULTRA, SUPER, QWEN].map((id) => short.prices[id])).toEqual([free, free, free]);
    expect(short.model).toBeDefined();
    const paid = { inputPerMillion: 1, outputPerMillion: 2 };
    expect(reviewConfig({ ...env, LIMPID_MODEL_PRICES: JSON.stringify({ [QWEN]: paid }) }).prices[QWEN]).toEqual(paid); // a set price wins
    expect(() => reviewConfig({ ...env, LIMPID_REVIEWER_MODELS: BEDROCK_NOVA, LIMPID_MODEL_PRICES: undefined })).toThrow(/no price/);
    expect(() => reviewConfig({ ...env, LIMPID_REVIEWER_MODELS: `free,${BEDROCK_NOVA}` })).toThrow(/allow-list/); // only on its own
    expect((await hosted.model!.complete({ ...request, modelId: ULTRA })).text).toBe(PASS);
    expect([hosted.model!.outputCeiling!(QWEN), hosted.model!.timeoutMs!(QWEN), hosted.model!.publicOnly!(QWEN)]).toEqual([900, 10_000, true]);
    expect(reviewConfig({ ...env, GROQ_API_KEY: "" }).model).toBeUndefined();
    expect(reviewConfig({ ...env, OPENROUTER_API_KEY: "" }).model).toBeUndefined();
    expect(reviewConfig({ ...env, LIMPID_REVIEWER_MODELS: `${BEDROCK_NOVA},${QWEN}` }).model).toBeUndefined(); // no Bedrock region
  });
});

describe("backup models (T-026)", () => {
  it("test_ac_269: a backup is the same family, listed once, and part of the policy", () => {
    expect(reviewers).toEqual([{ modelId: ULTRA, family: "nvidia", backups: [SUPER] }, { modelId: QWEN, family: "qwen" }]);
    expect(resolveReviewers(parseReviewerIds(` ${ULTRA} | ${SUPER} , ${QWEN} `), PRICES)).toEqual(reviewers);
    expect(() => resolveReviewers([`${ULTRA}|${QWEN}`], PRICES)).toThrow(/same family/);
    expect(() => resolveReviewers([ULTRA, SUPER], PRICES)).toThrow(/both nvidia/);
    expect(() => resolveReviewers([`${ULTRA}|${ULTRA}`], PRICES)).toThrow(/twice/);
    expect(() => resolveReviewers([`${ULTRA}|`], PRICES)).toThrow(/allow-list/);
    expect(() => resolveReviewers([`${ULTRA}|${SUPER}`], { [ULTRA]: free })).toThrow(/no price/);
    const version = (entries: string[]) => { const r = resolveReviewers(entries, PRICES); return policyVersion(policyFromConfig([], r.length, r.flatMap(candidatesOf))); };
    expect(version([`${ULTRA}|${SUPER}`, QWEN])).not.toBe(version([ULTRA, QWEN]));
  });

  it("test_ac_265: two families passing meet the quorum without asking a backup", async () => {
    expect(await gateAfter({})).toEqual({ asked: [ultra, qwen], decision: "pass", nvidia: [[ULTRA, 1, "pass"]] });
  });

  it.each([["over its limit", 429], ["down", 503], ["unreachable", new TypeError("connect")]])("test_ac_270: a model that is %s hands over to its backup, and the record shows both", async (_name, how) => {
    const result = await gateAfter({ [ultra]: how });
    expect(result.asked).toContain(backup);
    expect(result).toMatchObject({ decision: "pass", nvidia: [[ULTRA, 1, "error"], [SUPER, 2, "pass"]] });
  });

  it.each([["fails the change", FAIL, "fail"], ["answers with nonsense", "Looks good!", "error"]])("test_ac_271: a model that %s is never replaced", async (_name, text, status) => {
    const result = await gateAfter({ [ultra]: text });
    expect(result.asked).not.toContain(backup);
    expect(result).toMatchObject({ decision: "fail", nvidia: [[ULTRA, 1, status]] });
  });

  it("test_ac_271: the backup's verdict stands, and with no answer from either the gate stays closed", async () => {
    expect((await gateAfter({ [ultra]: 429, [backup]: FAIL })).decision).toBe("fail");
    expect((await gateAfter({ [ultra]: 429, [backup]: 429 })).decision).toBe("fail");
  });

  it.each([["runs out", 429], ["answers with nonsense", 200]])("test_ac_271: a fail on one part of a diff is final even if the model then %s", async (_name, then) => {
    const parts = DIFF + DIFF.replaceAll("a.ts", "b.ts");
    const asked: string[] = [];
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      const { model, messages } = JSON.parse(String(init?.body));
      asked.push(model);
      const first = messages[1].content.includes("+++ b/a.ts");
      if (model === ultra && !first) return new Response(JSON.stringify(answer({ choices: [{ finish_reason: "stop", message: { content: "Looks good!" } }] })), { status: then });
      return new Response(JSON.stringify(answer({ model, choices: [{ finish_reason: "stop", message: { content: model === ultra ? FAIL : PASS } }] })));
    });
    const store = new MemoryLedgerStore();
    const { revisionId } = await store.syncRevision(revisionKey);
    await store.enqueueReview(revisionId);
    const reviews: ReviewConfig = { reviewers, model: { ...hostedReviewModel(KEYS, send), publicOnly: () => false }, prices: PRICES, dailyCapUsd: 1, limits: { maxFiles: 50, maxChangedLines: 2_000, chunkChars: DIFF.length } };
    const run = await runReviewJobs({ store, github: async () => ({ compareDiff: async () => parts }), reviews, log: () => {} });
    expect(run.reviewed).toHaveLength(1);
    expect(asked).not.toContain(backup);
    const { evidence } = await store.snapshot(revisionId);
    expect(evidence.filter((e) => e.source === "nvidia").map((e) => [e.modelId, e.status, e.blockingCount])).toEqual([[ULTRA, "fail", 1]]);
  });

  it.each([
    ["an invalid reply", "Looks good!"],
    ["a fail that cites no changed line", JSON.stringify({ verdict: "fail", summary: "bad", findings: [{ severity: "high", file: "a.ts", line: 999, title: "t", detail: "d", blocking: true }] })],
  ])("test_ac_272: %s is not asked for again because the other reviewer was silent", async (_name, reply) => {
    const service = services({ [ultra]: reply, [qwen]: 429 });
    const store = new MemoryLedgerStore();
    const { revisionId } = await store.syncRevision(revisionKey);
    await store.enqueueReview(revisionId);
    const reviews: ReviewConfig = { reviewers, model: { ...hostedReviewModel(KEYS, service.send), publicOnly: () => false }, prices: PRICES, dailyCapUsd: 1 };
    const run = (at: number) => runReviewJobs({ store, github: async () => ({ compareDiff: async () => DIFF }), reviews, log: () => {} }, { now: () => new Date(at) });
    const start = Date.now() + 1_000;
    expect((await run(start)).reviewed).toHaveLength(1);
    service.asked.length = 0;
    delete service.behaviour[ultra];
    delete service.behaviour[qwen];
    await run(start + UNAVAILABLE_RETRY_MS[0]);
    expect(service.asked).toEqual([]);
    const { evidence } = await store.snapshot(revisionId);
    expect(evidence.filter((e) => e.kind === "model_review").map((e) => e.status)).toEqual(["error", "error"]);
  });

  it.each([
    ["a fail", FAIL, [ultra, qwen], []],
    ["an invalid reply", "Looks good!", [ultra, qwen], []],
    ["a pass", PASS, [ultra, qwen], [qwen]],
  ])("test_ac_272: when the server dies before the job is finished, %s already recorded still stands", async (_name, reply, first, second) => {
    const service = services({ [ultra]: reply, [qwen]: 429 });
    const store = new MemoryLedgerStore();
    const { revisionId } = await store.syncRevision(revisionKey);
    await store.enqueueReview(revisionId);
    const reviews: ReviewConfig = { reviewers, model: { ...hostedReviewModel(KEYS, service.send), publicOnly: () => false }, prices: PRICES, dailyCapUsd: 1 };
    const run = (at: number) => runReviewJobs({ store, github: async () => ({ compareDiff: async () => DIFF }), reviews, log: () => {} }, { now: () => new Date(at) });
    const start = Date.now() + 1_000;
    const died = vi.spyOn(store, "finishReviewJob").mockRejectedValueOnce(new Error("the server died"));
    await expect(run(start)).rejects.toThrow("the server died");
    died.mockRestore();
    expect(store.reviewJobs[0]).toMatchObject({ status: "pending", attempts: 0 });
    expect([...service.asked].sort()).toEqual([...first].sort());
    service.asked.length = 0;
    delete service.behaviour[ultra];
    delete service.behaviour[qwen];
    expect((await run(start + 60 * 60_000)).reviewed).toHaveLength(1);
    expect(service.asked).toEqual(second);
  });

  it("test_ac_272: a model can't make its own silence final by writing the title of an invalid reply", async () => {
    const parts = DIFF + DIFF.replaceAll("a.ts", "b.ts");
    const forged = JSON.stringify({ verdict: "pass", summary: "ok", findings: [{ severity: "low", file: "a.ts", line: 1, title: "Review error", detail: "d", blocking: false }] });
    let down = true;
    const asked: string[] = [];
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      const { model, messages } = JSON.parse(String(init?.body));
      asked.push(model);
      const first = messages[1].content.includes("+++ b/a.ts");
      if (model === qwen && !first && down) return new Response("{}", { status: 429 });
      return new Response(JSON.stringify(answer({ model, choices: [{ finish_reason: "stop", message: { content: model === qwen && first && down ? forged : PASS } }] })));
    });
    const store = new MemoryLedgerStore();
    const { revisionId } = await store.syncRevision(revisionKey);
    await store.enqueueReview(revisionId);
    const reviews: ReviewConfig = { reviewers, model: { ...hostedReviewModel(KEYS, send), publicOnly: () => false }, prices: PRICES, dailyCapUsd: 1, limits: { maxFiles: 50, maxChangedLines: 2_000, chunkChars: DIFF.length } };
    const run = (at: number) => runReviewJobs({ store, github: async () => ({ compareDiff: async () => parts }), reviews, log: () => {} }, { now: () => new Date(at) });
    const start = Date.now() + 1_000;
    expect((await run(start)).retried).toHaveLength(1);
    asked.length = 0;
    down = false;
    expect((await run(start + UNAVAILABLE_RETRY_MS[0])).reviewed).toHaveLength(1);
    expect(asked).toEqual([qwen, qwen]);
  });

  it.each([
    ["fail", { status: "fail" as const, blockingCount: 1, findings: [] }],
    ["invalid reply", { status: "error" as const, blockingCount: 1, findings: [INVALID_REPLY] }],
  ])("test_ac_272: a backup's %s still stands after that backup is taken off the list", async (_name, result) => {
    const service = services({});
    const store = new MemoryLedgerStore();
    const { revisionId } = await store.syncRevision(revisionKey);
    await store.enqueueReview(revisionId);
    const { evidenceId } = await store.startAttempt(revisionId, "model_review", "nvidia", SUPER);
    await store.finishAttempt(evidenceId, result);
    const shorter = resolveReviewers([ULTRA, QWEN], PRICES);
    const reviews: ReviewConfig = { reviewers: shorter, model: { ...hostedReviewModel(KEYS, service.send), publicOnly: () => false }, prices: PRICES, dailyCapUsd: 1 };
    expect((await runReviewJobs({ store, github: async () => ({ compareDiff: async () => DIFF }), reviews, log: () => {} })).reviewed).toHaveLength(1);
    expect(service.asked).toEqual([]);
  });

  it("test_ac_272: a repeat run ends at once when a reviewer already failed the revision", async () => {
    const service = services({});
    const store = new MemoryLedgerStore();
    const { revisionId } = await store.syncRevision(revisionKey);
    await store.enqueueReview(revisionId);
    const { evidenceId } = await store.startAttempt(revisionId, "model_review", "qwen", QWEN);
    await store.finishAttempt(evidenceId, { status: "fail", blockingCount: 1, findings: [] });
    store.reviewJobs[0].attempts = 1; // the run that recorded it died before finishing the job
    const reviews: ReviewConfig = { reviewers, model: { ...hostedReviewModel(KEYS, service.send), publicOnly: () => false }, prices: PRICES, dailyCapUsd: 1 };
    const run = await runReviewJobs({ store, github: async () => ({ compareDiff: async () => DIFF }), reviews, log: () => {} });
    expect(run.reviewed).toHaveLength(1);
    expect(service.asked).toEqual([]);
  });

  it("test_ac_272: with no answer the job runs again later, asks only the silent reviewer, and gives up in the end", async () => {
    const start = async (behaviour: Record<string, number | string>) => {
      const service = services(behaviour);
      const store = new MemoryLedgerStore();
      const { revisionId } = await store.syncRevision(revisionKey);
      await store.enqueueReview(revisionId);
      const reviews: ReviewConfig = { reviewers, model: { ...hostedReviewModel(KEYS, service.send), publicOnly: () => false }, prices: PRICES, dailyCapUsd: 1 };
      let time = Date.now() + 1_000;
      const run = () => runReviewJobs({ store, github: async () => ({ compareDiff: async () => DIFF }), reviews, log: () => {} }, { now: () => new Date(time) });
      return { ...service, store, run, wait: (ms: number) => { time += ms; }, revisionId };
    };

    const t = await start({ [ultra]: 429, [backup]: 429 });
    expect((await t.run()).retried).toHaveLength(1);
    expect(t.asked).toHaveLength(3);
    t.wait(UNAVAILABLE_RETRY_MS[0] - 1);
    expect((await t.run()).retried).toHaveLength(0);
    t.wait(1);
    t.asked.length = 0;
    delete t.behaviour[ultra];
    expect((await t.run()).reviewed).toHaveLength(1);
    expect(t.asked).toEqual([ultra]); // Qwen had already passed this revision
    const { evidence } = await t.store.snapshot(t.revisionId);
    expect(evidence.filter((e) => e.kind === "model_review").map((e) => [e.source, e.status])).toEqual(expect.arrayContaining([["qwen", "pass"], ["nvidia", "pass"]]));

    const down = await start({ [ultra]: 503, [backup]: 503 });
    for (const ms of UNAVAILABLE_RETRY_MS) {
      expect((await down.run()).retried).toHaveLength(1);
      down.wait(ms);
    }
    expect((await down.run()).dead).toHaveLength(1);

    const failed = await start({ [ultra]: 503, [backup]: 503, [qwen]: FAIL });
    expect((await failed.run()).reviewed).toHaveLength(1); // one verdict of "fail" is final
  });

  it("test_ac_273: every hunk line shows the number a finding must cite", () => {
    const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -4,3 +6,3 @@ fn\n keep\n-old\n+new\n+++ odd\n end\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-x\n+y\n";
    const { user } = buildReviewPrompt({ index: 0, files: ["a.ts", "b.ts"], text: diff }, 1);
    for (const line of ["new 6  keep", "old 5 -old", "new 7 +new", "new 8 +++ odd", "new 9  end", "old 1 -x", "new 1 +y"]) expect(user.split("\n")).toContain(line);
    expect(user).toContain("\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n");
    expect(numberDiffLines(diff).map((l) => l.text).join("\n")).toBe(diff);
  });
});
