import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConverseCommand, type ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateGate } from "../gate/evaluate";
import { ledgerDecider } from "../gate/ledger-decider";
import { policyFromConfig } from "../gate/policy";
import { reconcileGate, type GateGitHub, type PullSnapshot } from "../gate/reconcile";
import type { ObservedCheckRun, SpikeVerdict } from "../gate/spike";
import { MemoryLedgerStore } from "../ledger/store";
import { reviewConfig } from "../server/deps";
import { bedrockReviewModel, type ConverseClient } from "./bedrock";
import { costUsd, type PriceTable } from "./cost";
import { estimateReviewCost, runReviewJobs } from "./jobs";
import { buildReviewPrompt } from "./prompt";
import { MAX_OUTPUT_TOKENS, reviewChunk } from "./reviewer";
import type { Reviewer } from "./types";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");
const V2 = fixture("demo-v2.diff");
const V3 = fixture("demo-v3.diff");

const CLAUDE = "au.anthropic.claude-haiku-5-5";
const NOVA = "apac.amazon.nova-pro-v1:0";
const PRICES: PriceTable = { [CLAUDE]: { inputPerMillion: 1, outputPerMillion: 5 }, [NOVA]: { inputPerMillion: 0.8, outputPerMillion: 3.2 } };
const REVIEWERS: Reviewer[] = [
  { modelId: CLAUDE, family: "anthropic" },
  { modelId: NOVA, family: "amazon-nova" },
];
const NONCE = "0123456789abcdef01234567";
const PASS = JSON.stringify({ verdict: "pass", summary: "ok", findings: [] });
const chunk = { index: 0, files: ["src/config.ts"], text: V2 };

type Reply = Partial<ConverseCommandOutput> | Error | ((command: ConverseCommand, signal?: AbortSignal) => Promise<ConverseCommandOutput>);

/** A fake Converse client that records each command and answers with the next scripted reply. */
function fakeClient(...replies: Reply[]): ConverseClient & { commands: ConverseCommand[]; signals: (AbortSignal | undefined)[] } {
  const commands: ConverseCommand[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  return {
    commands,
    signals,
    async send(command, options) {
      commands.push(command);
      signals.push(options?.abortSignal);
      const reply = replies[Math.min(commands.length - 1, replies.length - 1)];
      if (reply instanceof Error) throw reply;
      if (typeof reply === "function") return reply(command, options?.abortSignal);
      return { $metadata: {}, ...reply } as ConverseCommandOutput;
    },
  };
}

const answer = (text: string, usage = { inputTokens: 1_200, outputTokens: 80, totalTokens: 1_280 }): Partial<ConverseCommandOutput> => ({
  output: { message: { role: "assistant", content: [{ text }] } },
  stopReason: "end_turn",
  usage,
});

afterEach(() => vi.useRealTimers());

describe("the Bedrock reviewer model (T-008c)", () => {
  it("test_ac_201: sends one Converse request with the system prompt, the diff as the user turn, the output cap, temperature 0 and the call's abort signal", async () => {
    const client = fakeClient(answer(PASS));
    const result = await reviewChunk(bedrockReviewModel(client), REVIEWERS[0], chunk, { chunkCount: 1, nonce: NONCE });
    expect(result).toMatchObject({ status: "pass", usage: { inputTokens: 1_200, outputTokens: 80 } });
    expect(result.usageEstimated).toBeUndefined();
    const prompt = buildReviewPrompt(chunk, 1, NONCE);
    expect(client.commands[0].input).toEqual({
      modelId: CLAUDE,
      system: [{ text: prompt.system }],
      messages: [{ role: "user", content: [{ text: prompt.user }] }],
      inferenceConfig: { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0 },
    });
    expect(client.signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("test_ac_202: text split across content blocks is joined before the strict parse", async () => {
    const half = PASS.length / 2;
    const client = fakeClient({ ...answer(""), output: { message: { role: "assistant", content: [{ text: PASS.slice(0, half) }, { text: PASS.slice(half) }] } } });
    expect(await reviewChunk(bedrockReviewModel(client), REVIEWERS[0], chunk, { chunkCount: 1, nonce: NONCE })).toMatchObject({ status: "pass" });
  });

  it("test_ac_203: a refused call (no access, throttled) is an error, never a pass, and is metered at its worst case", async () => {
    const denied = Object.assign(new Error("anthropic.claude-haiku-5-5 is not available for this account."), { name: "AccessDeniedException" });
    const result = await reviewChunk(bedrockReviewModel(fakeClient(denied)), REVIEWERS[0], chunk, { chunkCount: 1, nonce: NONCE });
    const prompt = buildReviewPrompt(chunk, 1, NONCE);
    expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/not available/), usageEstimated: true });
    expect(result.usage).toEqual({ inputTokens: Math.ceil((prompt.system.length + prompt.user.length) / 3), outputTokens: MAX_OUTPUT_TOKENS });
  });

  it("test_ac_204: a reply without token usage is refused, so no review goes unmetered", async () => {
    const client = fakeClient({ output: { message: { role: "assistant", content: [{ text: PASS }] } }, stopReason: "end_turn" });
    const result = await reviewChunk(bedrockReviewModel(client), REVIEWERS[0], chunk, { chunkCount: 1, nonce: NONCE });
    expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/no token usage/), usageEstimated: true });
  });

  it("test_ac_205: a reply cut off at the output cap is an error, and its real usage is metered", async () => {
    const client = fakeClient({ ...answer(PASS.slice(0, 20), { inputTokens: 900, outputTokens: MAX_OUTPUT_TOKENS, totalTokens: 900 + MAX_OUTPUT_TOKENS }), stopReason: "max_tokens" });
    const result = await reviewChunk(bedrockReviewModel(client), REVIEWERS[0], chunk, { chunkCount: 1, nonce: NONCE });
    expect(result).toMatchObject({ status: "error", usage: { inputTokens: 900, outputTokens: MAX_OUTPUT_TOKENS } });
    expect(result.usageEstimated).toBeUndefined();
  });

  it("test_ac_206: a call that times out is aborted and metered at its worst case; one never sent costs nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = fakeClient(() => new Promise(() => {}));
    const pending = reviewChunk(bedrockReviewModel(client), REVIEWERS[0], chunk, { chunkCount: 1, timeoutMs: 1_000, nonce: NONCE });
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/timed out/), usageEstimated: true });
    expect(client.signals[0]?.aborted).toBe(true);

    const unsent = fakeClient(answer(PASS));
    const stopped = new AbortController();
    stopped.abort(new Error("job past its deadline"));
    const skipped = await reviewChunk(bedrockReviewModel(unsent), REVIEWERS[0], chunk, { chunkCount: 1, signal: stopped.signal, nonce: NONCE });
    expect(skipped).toMatchObject({ status: "error", usage: { inputTokens: 0, outputTokens: 0 }, error: "job past its deadline" });
    expect(unsent.commands).toHaveLength(0);
  });

  it("test_ac_207: the budget reserved for a review covers every reviewer's calls failing at their worst case", () => {
    const manyFiles = Array.from({ length: 40 }, (_, i) => `diff --git a/src/a-very-long-directory-name/for-the-estimate/file-${i}.ts b/src/a-very-long-directory-name/for-the-estimate/file-${i}.ts\n--- a/src/a-very-long-directory-name/for-the-estimate/file-${i}.ts\n+++ b/src/a-very-long-directory-name/for-the-estimate/file-${i}.ts\n@@ -1 +1 @@\n-a\n+b\n`).join("");
    for (const diff of [V3, manyFiles]) {
      const prompt = buildReviewPrompt({ index: 0, files: diff === V3 ? ["src/config.ts"] : Array.from({ length: 40 }, (_, i) => `src/a-very-long-directory-name/for-the-estimate/file-${i}.ts`), text: diff }, 1, NONCE);
      const worst = { inputTokens: Math.ceil((prompt.system.length + prompt.user.length) / 3), outputTokens: MAX_OUTPUT_TOKENS };
      const allFail = REVIEWERS.reduce((sum, r) => sum + costUsd(worst, PRICES[r.modelId]), 0);
      expect(estimateReviewCost(diff, REVIEWERS, PRICES)).toBeGreaterThanOrEqual(allFail - 1e-6);
    }
  });
});

describe("review configuration with Bedrock (T-008c)", () => {
  const env = { LIMPID_REVIEWER_MODELS: `${CLAUDE},${NOVA}`, LIMPID_MODEL_PRICES: JSON.stringify(PRICES) };

  it("test_ac_208: builds the Bedrock client in BEDROCK_REGION only when reviewers are configured", () => {
    const regions: string[] = [];
    const make = (region: string) => {
      regions.push(region);
      return fakeClient(answer(PASS));
    };
    expect(reviewConfig({ ...env, BEDROCK_REGION: "ap-southeast-2" }, make).model).toBeDefined();
    expect(regions).toEqual(["ap-southeast-2"]);
    expect(reviewConfig(env, make).model).toBeUndefined(); // integration not connected: reviews record an error
    expect(reviewConfig({ BEDROCK_REGION: "ap-southeast-2" }, make).model).toBeUndefined(); // no reviewers: no client
    expect(regions).toEqual(["ap-southeast-2"]);
  });
});

describe("the gate with Bedrock reviewers (T-008c)", () => {
  const CI = 15368;
  const OUR_APP = 777;
  const A = "a".repeat(40);
  const trusted = [{ appId: CI, name: "verify" }];

  class FakeGitHub implements GateGitHub {
    runs: ObservedCheckRun[] = [{ id: 1, name: "verify", headSha: A, status: "completed", conclusion: "success", producerAppId: CI, startedAt: new Date(0).toISOString() }];
    pull: PullSnapshot = { number: 1, state: "open", headSha: A, isFork: false, baseSha: "b".repeat(40), baseRepoId: 99 };
    published: SpikeVerdict["kind"][] = [];
    constructor(public diff: string) {}
    async getPull() {
      return { ...this.pull };
    }
    async listCheckRuns(sha: string) {
      const runs = this.runs.filter((r) => r.headSha === sha);
      return { runs, complete: true, totalCount: runs.length };
    }
    async publish(_sha: string, verdict: SpikeVerdict) {
      this.published.push(verdict.kind);
    }
    async compareDiff() {
      return this.diff;
    }
  }

  async function gateWith(diff: string, client: ConverseClient) {
    const store = new MemoryLedgerStore();
    const gh = new FakeGitHub(diff);
    const reviews = { reviewers: REVIEWERS, model: bedrockReviewModel(client), prices: PRICES, dailyCapUsd: 1 };
    const policy = policyFromConfig(trusted, REVIEWERS.length);
    const reconcile = () => reconcileGate(gh, 1, ledgerDecider(store, { githubInstallationId: 42, owner: "acme", repo: "demo" }, policy), OUR_APP);
    await reconcile();
    await runReviewJobs({ store, github: async () => gh, reviews });
    const verdict = (await reconcile()).verdict;
    const { evidence } = await store.snapshot(store.revisions[0].id);
    return { verdict, evidence, store, policy };
  }

  it("test_ac_209: demo v3 passes with two Bedrock families approving; one family refused keeps the gate closed", async () => {
    const ok = await gateWith(V3, fakeClient(answer(PASS)));
    expect(ok.verdict).toBe("pass");
    expect(ok.evidence.filter((e) => e.kind === "model_review").map((e) => [e.source, e.status])).toEqual([
      ["anthropic", "pass"],
      ["amazon-nova", "pass"],
    ]);

    const denied = fakeClient((command) => {
      if (command.input.modelId === CLAUDE) throw Object.assign(new Error("not available for this account"), { name: "AccessDeniedException" });
      return Promise.resolve({ $metadata: {}, ...answer(PASS) } as ConverseCommandOutput);
    });
    const half = await gateWith(V3, denied);
    expect(half.verdict).not.toBe("pass");
    expect(evaluateGate({ policy: half.policy, evidence: half.evidence, signedOff: false }).decision).not.toBe("pass");
    const spend = [...half.store.spend.values()][0];
    expect(spend.reservedUsd).toBe(0);
    expect(spend.costUsd).toBeGreaterThan(0); // the refused call is metered at its worst case
  });
});
