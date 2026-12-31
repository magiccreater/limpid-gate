import { HOSTED_PRICES } from "./hosted";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateGate } from "../gate/evaluate";
import { MAX_ATTEMPTS } from "../gate/jobs";
import { ledgerDecider } from "../gate/ledger-decider";
import { needsReview, policyFromConfig, policyFromTrusted, policyVersion } from "../gate/policy";
import { reconcileGate, type GateGitHub, type PullSnapshot } from "../gate/reconcile";
import { parseRepoPolicy } from "../gate/repo-policy";
import type { ObservedCheckRun, SpikeVerdict } from "../gate/spike";
import { compareDiff, MAX_DIFF_BYTES } from "../github/app";
import { createHmac } from "node:crypto";
import { gatePolicyFor, handleWebhook, type RepoGitHub, type WebhookDeps } from "../github/webhook-handler";
import { MemoryLedgerStore } from "../ledger/store";
import { reviewConfig } from "../server/deps";
import { planChunks } from "./chunk";
import { CALL_OVERHEAD_TOKENS, type PriceTable } from "./cost";
import { buildReviewPrompt } from "./prompt";
import { estimateReviewCost, runReviewJobs, type ReviewConfig } from "./jobs";
import type { ReviewModel, Reviewer } from "./types";

const planFiles = (diff: string) => {
  const plan = planChunks(diff);
  return plan.kind === "ok" ? plan.chunks[0].files : [];
};
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");
const V2 = fixture("demo-v2.diff");
const V3 = fixture("demo-v3.diff");

const CI = 15368;
const OUR_APP = 777;
const A = "a".repeat(40);
const BASE = "b".repeat(40);
const CLAUDE = "au.anthropic.claude-haiku-5-5";
const NOVA = "apac.amazon.nova-pro-v1:0";
const PRICES: PriceTable = { [CLAUDE]: { inputPerMillion: 1, outputPerMillion: 5 }, [NOVA]: { inputPerMillion: 0.8, outputPerMillion: 3.2 } };
const REVIEWERS: Reviewer[] = [
  { modelId: CLAUDE, family: "anthropic" },
  { modelId: NOVA, family: "amazon-nova" },
];
const ref = { githubInstallationId: 42, owner: "acme", repo: "demo" };
const trusted = [{ appId: CI, name: "verify" }];
const policy = policyFromConfig(trusted, REVIEWERS.length);
const PASS = JSON.stringify({ verdict: "pass", summary: "ok", findings: [] });

const passingModel = (): ReviewModel & { calls: number } => {
  const m = { calls: 0, async complete() { m.calls++; return { text: PASS, usage: { inputTokens: 1_000, outputTokens: 100 } }; } };
  return m;
};

/** GitHub for one PR: a passing CI run, the gate checks we publish, and the PR's diff. */
class FakeGitHub implements GateGitHub {
  runs: ObservedCheckRun[] = [{ id: 1, name: "verify", headSha: A, status: "completed", conclusion: "success", producerAppId: CI, startedAt: new Date(0).toISOString() }];
  pull: PullSnapshot = { number: 1, state: "open", headSha: A, isFork: false, baseSha: BASE, baseRepoId: 99 };
  published: SpikeVerdict["kind"][] = [];
  diff: string | null | Error = V3;
  diffCalls = 0;
  async getPull() {
    return { ...this.pull };
  }
  async listCheckRuns(sha: string) {
    const runs = this.runs.filter((r) => r.headSha === sha);
    return { runs, complete: true, totalCount: runs.length };
  }
  async publish(sha: string, verdict: SpikeVerdict) {
    this.published.push(verdict.kind);
    this.runs.push({ id: this.runs.length + 100, name: "limpid/gate", headSha: sha, status: verdict.kind === "pending" ? "in_progress" : "completed", conclusion: verdict.kind === "pass" ? "success" : verdict.kind === "fail" ? "failure" : null, producerAppId: OUR_APP });
  }
  async compareDiff(base: string, head: string) {
    this.diffCalls++;
    expect([base, head]).toEqual([this.pull.baseSha, this.pull.headSha]);
    if (this.diff instanceof Error) throw this.diff;
    return this.diff;
  }
}

function setup(reviews: Partial<ReviewConfig> = {}) {
  const store = new MemoryLedgerStore();
  const gh = new FakeGitHub();
  const config: ReviewConfig = { reviewers: REVIEWERS, model: passingModel(), prices: PRICES, dailyCapUsd: 1, ...reviews };
  const reconcile = () => reconcileGate(gh, 1, ledgerDecider(store, ref, policyFromConfig(trusted, config.reviewers.length)), OUR_APP);
  const review = (options: Parameters<typeof runReviewJobs>[1] = {}) => runReviewJobs({ store, github: async () => gh, reviews: config }, options);
  return { store, gh, config, reconcile, review };
}

afterEach(() => vi.unstubAllGlobals());

describe("review jobs (T-008b)", () => {
  it("test_ac_101: with reviewers configured the gate queues one review per revision and stays pending until it runs", async () => {
    const { store, reconcile } = setup();
    expect((await reconcile()).verdict).toBe("pending"); // CI passed, but no scan or review evidence yet
    await reconcile();
    expect(store.reviewJobs).toHaveLength(1);
    expect(store.reviewJobs[0]).toMatchObject({ revisionId: store.revisions[0].id, status: "pending" });
  });

  it("test_ac_102: a review job scans and reviews the exact base...head diff, then the gate passes on demo v3", async () => {
    const { store, gh, reconcile, review, config } = setup();
    await reconcile();
    const run = await review();
    expect(run.reviewed).toEqual([store.reviewJobs[0].id]);
    expect(gh.diffCalls).toBe(1);
    const { evidence } = await store.snapshot(store.revisions[0].id);
    expect(evidence.map((e) => [e.kind, e.source, e.status])).toEqual([
      ["ci_check", "verify", "pass"],
      ["secret_scan", "limpid-scanner", "pass"],
      ["pattern_scan", "limpid-scanner", "pass"],
      ["pattern_scan", "limpid-crypto", "pass"],
      ["pattern_scan", "limpid-quantum", "pass"],
      ["model_review", "anthropic", "pass"],
      ["model_review", "amazon-nova", "pass"],
    ]);
    expect((config.model as ReturnType<typeof passingModel>).calls).toBe(2);
    expect(store.jobs.filter((j) => j.status === "pending")).toHaveLength(1); // a reconcile was queued
    expect((await reconcile()).verdict).toBe("pass");
    expect(store.reviewJobs[0].status).toBe("done");
  });

  it("test_ac_267: a reviewer that may only see public code is sent nothing from a private or unknown repository", async () => {
    for (const isPublic of [undefined, false, true]) {
      const model = { ...passingModel(), publicOnly: () => true };
      const complete = vi.fn(model.complete);
      const { store, gh, reconcile, review } = setup({ model: { ...model, complete }, requireTrustedAuthor: true });
      gh.pull = { ...gh.pull, isPublic, repoPolicy: { kind: "ok", policy: { author: "openai" } } };
      await reconcile();
      await review();
      expect(complete).toHaveBeenCalledTimes(isPublic ? 2 : 0);
      const { evidence } = await store.snapshot(store.revisions[0].id);
      expect(evidence.filter((e) => e.kind === "model_review").map((e) => e.status)).toEqual(isPublic ? ["pass", "pass"] : ["error", "error"]);
      expect((await reconcile()).verdict).toBe(isPublic ? "pass" : "fail");
    }
  });

  it("test_ac_103: demo v2 fails the gate even with both reviewers saying pass (the secret scan blocks)", async () => {
    const { gh, reconcile, review } = setup();
    gh.diff = V2;
    await reconcile();
    await review();
    expect((await reconcile()).verdict).toBe("fail");
  });

  describe("T-028: skipping reviews a scan already blocks", () => {
    const run = async (diff: string, reviews: Partial<ReviewConfig>) => {
      const model = passingModel();
      const t = setup({ model, ...reviews });
      t.gh.diff = diff;
      await t.reconcile();
      const result = await t.review();
      const { evidence } = await t.store.snapshot(t.store.revisions[0].id);
      return { ...t, model, result, reviewed: evidence.filter((e) => e.kind === "model_review").length };
    };

    it.each([["a secret", "demo-v2.diff"], ["weak crypto", "demo-weak-crypto.diff"]])("test_ac_280: with %s found, no model is asked and the gate still fails", async (_, name) => {
      const r = await run(fixture(name), { skipBlocked: true });
      expect([r.model.calls, r.reviewed]).toEqual([0, 0]);
      expect(r.result.reviewed).toHaveLength(1);
      expect((await r.reconcile()).verdict).toBe("fail");
    });

    it("test_ac_281: without the setting a blocked change is still reviewed", async () => {
      const r = await run(V2, {});
      expect([r.model.calls, r.reviewed]).toEqual([2, 2]);
    });

    it("test_ac_282: a change the scans don't block is reviewed as before, warnings included", async () => {
      const clean = await run(V3, { skipBlocked: true });
      expect(clean.model.calls).toBe(2);
      expect((await clean.reconcile()).verdict).toBe("pass");
      const rsa = ["diff --git a/src/k.ts b/src/k.ts", "new file mode 100644", "--- /dev/null", "+++ b/src/k.ts", "@@ -0,0 +1,2 @@", '+import { generateKeyPairSync } from "node:crypto";', '+export const pair = () => generateKeyPairSync("rsa", { modulusLength: 3072 });', ""].join("\n");
      const warned = await run(rsa, { skipBlocked: true });
      const { evidence } = await warned.store.snapshot(warned.store.revisions[0].id);
      expect(evidence.find((e) => e.source === "limpid-quantum")?.blockingCount).toBeGreaterThan(0);
      expect(warned.model.calls).toBe(2);
      const risky = await run(["diff --git a/src/f.ts b/src/f.ts", "new file mode 100644", "--- /dev/null", "+++ b/src/f.ts", "@@ -0,0 +1,1 @@", "+export const f = (s: string) => eval(s);", ""].join("\n"), { skipBlocked: true });
      const scans = (await risky.store.snapshot(risky.store.revisions[0].id)).evidence.filter((e) => e.source === "limpid-scanner");
      expect(scans.map((e) => [e.kind, e.blockingCount])).toEqual([["secret_scan", 0], ["pattern_scan", 1]]);
      expect(risky.model.calls).toBe(2);
      expect((await risky.reconcile()).verdict).toBe("pass");
    });

    it("test_ac_283: the next commit that clears the scan gets its reviews and can pass", async () => {
      const r = await run(V2, { skipBlocked: true });
      const fixed = "c".repeat(40);
      r.gh.pull.headSha = fixed;
      r.gh.diff = V3;
      r.gh.runs.push({ id: 2, name: "verify", headSha: fixed, status: "completed", conclusion: "success", producerAppId: CI, startedAt: new Date().toISOString() });
      await r.reconcile();
      await r.review();
      expect(r.model.calls).toBe(2);
      expect((await r.reconcile()).verdict).toBe("pass");
    });

    it("test_ac_284: the setting is off unless it is exactly true, and a typo is refused", () => {
      expect(reviewConfig({}).skipBlocked).toBeUndefined();
      expect(reviewConfig({ LIMPID_SKIP_BLOCKED_REVIEWS: "false" }).skipBlocked).toBeUndefined();
      expect(reviewConfig({ LIMPID_SKIP_BLOCKED_REVIEWS: "true" }).skipBlocked).toBe(true);
      expect(() => reviewConfig({ LIMPID_SKIP_BLOCKED_REVIEWS: "yes" })).toThrow(/true or false/);
    });
  });

  it("test_ac_104: a diff GitHub can't provide fails the scan and every review: the gate fails, it never passes unreviewed", async () => {
    const { store, gh, reconcile, review, config } = setup();
    gh.diff = null;
    await reconcile();
    await review();
    expect((config.model as ReturnType<typeof passingModel>).calls).toBe(0);
    const { evidence } = await store.snapshot(store.revisions[0].id);
    expect(evidence.filter((e) => e.kind !== "ci_check").map((e) => [e.kind, e.status])).toEqual([
      ["secret_scan", "fail"],
      ["pattern_scan", "fail"],
      ["pattern_scan", "fail"],
      ["pattern_scan", "fail"],
      ["model_review", "fail"],
      ["model_review", "fail"],
    ]);
    expect((await reconcile()).verdict).toBe("fail");
  });

  it("test_ac_105: with no Bedrock client yet, configured reviews record an error, so the gate stays closed", async () => {
    const { store, reconcile, review } = setup({ model: undefined });
    await reconcile();
    await review();
    const reviews = (await store.snapshot(store.revisions[0].id)).evidence.filter((e) => e.kind === "model_review");
    expect(reviews.map((e) => e.status)).toEqual(["error", "error"]);
    expect((await reconcile()).verdict).toBe("fail");
  });

  it("test_ac_106: over the daily budget, no model is called and the reviews record an error; spend is reserved then settled", async () => {
    const tight = setup({ dailyCapUsd: 0.000001 });
    await tight.reconcile();
    await tight.review();
    expect((tight.config.model as ReturnType<typeof passingModel>).calls).toBe(0);
    expect((await tight.store.snapshot(tight.store.revisions[0].id)).evidence.filter((e) => e.kind === "model_review").map((e) => e.status)).toEqual(["error", "error"]);

    const roomy = setup({ dailyCapUsd: 5 });
    await roomy.reconcile();
    await roomy.review({ now: () => new Date("2026-12-14T10:00:00Z") });
    const [spend] = [...roomy.store.spend.entries()];
    expect(spend[0]).toMatch(/:2026-12-14$/);
    expect(spend[1].reservedUsd).toBeCloseTo(0, 9); // the reservation was released
    expect(spend[1].costUsd).toBeCloseTo(0.0015 + 0.00112, 9); // both reviewers' metered cost
    expect(spend[1].reviews).toBe(1);
  });

  it("test_ac_107: a job for a revision the PR has moved past is skipped without scanning or reviewing", async () => {
    const { store, gh, reconcile, review } = setup();
    await reconcile();
    gh.pull.headSha = "c".repeat(40); // pushed before the job ran
    gh.runs = [];
    await reconcile();
    const run = await review({ limit: 1 });
    expect(run.skipped).toEqual([store.reviewJobs[0].id]);
    expect(gh.diffCalls).toBe(0);
    expect((await store.snapshot(store.revisions[0].id)).evidence.filter((e) => e.kind !== "ci_check")).toEqual([]);
  });

  it("T-023 AC-006: logs one event per job with its outcome, and never the diff", async () => {
    const { store, gh, config, reconcile } = setup();
    await reconcile();
    const events: Record<string, unknown>[] = [];
    const deps = { store, github: async () => gh, reviews: config, log: (e: Record<string, unknown>) => events.push(e) };
    gh.diff = new Error("GitHub GET /compare failed: 502");
    await runReviewJobs(deps);
    gh.diff = V2;
    await runReviewJobs({ ...deps }, { now: () => new Date(Date.now() + 60_000) });
    expect(events).toMatchObject([
      { job: store.reviewJobs[0].id, pr: 1, outcome: "retry", attempts: 1, error: "GitHub GET /compare failed: 502", retryAt: expect.any(String) },
      { job: store.reviewJobs[0].id, pr: 1, outcome: "reviewed", attempts: 2 },
    ]);
    const text = JSON.stringify(events);
    for (const line of V2.split("\n").filter((l) => /^\+[^+]/.test(l) && l.trim().length > 12)) expect(text).not.toContain(line.slice(1).trim());
  });

  it("test_ac_108: a GitHub failure retries with backoff and the job is dead after the last attempt", async () => {
    const { store, gh, reconcile, review } = setup();
    gh.diff = new Error("GitHub GET /compare failed: 502");
    await reconcile();
    let clock = Date.parse("2026-12-14T00:00:00Z");
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const run = await review({ now: () => new Date(clock) });
      expect(i < MAX_ATTEMPTS ? run.retried : run.dead).toEqual([store.reviewJobs[0].id]);
      clock += 10 * 60_000;
    }
    expect(store.reviewJobs[0]).toMatchObject({ status: "dead", attempts: MAX_ATTEMPTS });
    expect(store.reviewJobs[0].lastError).toMatch(/502/);
  });

  it("test_ac_109: a job that stalls past its deadline records a retry and writes no evidence afterwards", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { store, gh, reconcile, review } = setup();
      await reconcile();
      let release!: (d: string) => void;
      gh.compareDiff = async () => new Promise<string>((r) => (release = r)); // GitHub hangs
      const pending = review({ budgetMs: 10_000 });
      await vi.advanceTimersByTimeAsync(10_000);
      const run = await pending;
      expect(run.retried).toEqual([store.reviewJobs[0].id]);
      release(V3); // the stalled request finally answers
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect((await store.snapshot(store.revisions[0].id)).evidence.filter((e) => e.kind !== "ci_check")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without reviewers nothing changes: no review is queued and the policy version is the old one", async () => {
    const { store, reconcile } = setup({ reviewers: [] });
    expect((await reconcile()).verdict).toBe("pass");
    expect(store.reviewJobs).toEqual([]);
    expect(needsReview(policyFromConfig(trusted, 0))).toBe(false);
    expect(policyVersion(policyFromConfig(trusted, 0))).toBe(policyVersion({ requiredCiChecks: trusted, secretScan: "off", patternScan: "off", minModelFamilies: 0, humanSignoff: false }));
    expect(policy).toMatchObject({ secretScan: "block", patternScan: "warn", minModelFamilies: 2 });
  });

  it("estimates the most a review can cost before running it", () => {
    const estimate = estimateReviewCost(V3, REVIEWERS, PRICES);
    const prompt = buildReviewPrompt({ index: 0, files: planFiles(V3), text: V3 }, 1);
    const tokensIn = Buffer.byteLength(prompt.system) + Buffer.byteLength(prompt.user) + CALL_OVERHEAD_TOKENS; // a hard bound, not a guess (Codex P1 on #21)
    expect(estimate).toBeCloseTo((tokensIn * 1 + 2_000 * 5) / 1e6 + (tokensIn * 0.8 + 2_000 * 3.2) / 1e6, 5);
    expect(estimateReviewCost("", REVIEWERS, PRICES)).toBe(0);
  });

  it("evaluates a review-required revision with reviews but no CI as pending, not pass", () => {
    expect(evaluateGate({ policy, evidence: [], signedOff: false }).decision).toBe("pending");
  });
});

describe("review configuration (T-008b)", () => {
  it("reads reviewers, prices and the daily cap from the environment, refusing bad values", () => {
    const prices = JSON.stringify(PRICES);
    expect(reviewConfig({})).toEqual({ reviewers: [], prices: HOSTED_PRICES, dailyCapUsd: 1 });
    expect(reviewConfig({ LIMPID_REVIEWER_MODELS: `${CLAUDE},${NOVA}`, LIMPID_MODEL_PRICES: prices, LIMPID_REVIEW_DAILY_CAP_USD: "2.5" })).toMatchObject({ reviewers: REVIEWERS, dailyCapUsd: 2.5 });
    expect(() => reviewConfig({ LIMPID_REVIEWER_MODELS: CLAUDE })).toThrow(/no price/);
    expect(() => reviewConfig({ LIMPID_REVIEW_DAILY_CAP_USD: "-1" })).toThrow(/non-negative/);
  });
});

describe("fetching the diff from GitHub (T-008b)", () => {
  const answer = (status: number, body: string, headers: Record<string, string> = {}) => vi.fn(async () => new Response(body, { status, headers }));

  it("asks for the three-dot compare as a diff, and returns null when GitHub can't make it or it's too large", async () => {
    const ok = answer(200, "diff --git a/x b/x\n");
    vi.stubGlobal("fetch", ok);
    expect(await compareDiff("t", "acme", "demo", BASE, A)).toBe("diff --git a/x b/x\n");
    const [url, init] = ok.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.github.com/repos/acme/demo/compare/${BASE}...${A}`);
    expect((init.headers as Record<string, string>).accept).toBe("application/vnd.github.diff");
    expect(init.signal).toBeInstanceOf(AbortSignal);

    vi.stubGlobal("fetch", answer(406, "too big"));
    expect(await compareDiff("t", "acme", "demo", BASE, A)).toBeNull();
    vi.stubGlobal("fetch", answer(200, "x", { "content-length": String(MAX_DIFF_BYTES + 1) }));
    expect(await compareDiff("t", "acme", "demo", BASE, A)).toBeNull();
    vi.stubGlobal("fetch", answer(502, JSON.stringify({ message: "Bad Gateway" })));
    await expect(compareDiff("t", "acme", "demo", BASE, A)).rejects.toThrow(/502 Bad Gateway/);
  });
});

describe("the webhook starts the jobs route (T-008b)", () => {
  const SECRET = "kick-secret";
  const body = JSON.stringify({ action: "opened", installation: { id: 42 }, repository: { name: "demo", owner: { login: "acme" } }, pull_request: { number: 1 } });
  const request = (id: string) =>
    new Request("https://preview.example.amplifyapp.com/api/github/webhook", {
      method: "POST",
      headers: { "x-github-event": "pull_request", "x-github-delivery": id, "x-hub-signature-256": "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex") },
      body,
    });

  it("test_ac_110: with reviewers configured it kicks the jobs route on its own origin; without them it doesn't", async () => {
    for (const reviewers of [REVIEWERS, []]) {
      const gh = new FakeGitHub();
      const kicked: string[] = [];
      const deps: WebhookDeps = {
        secret: SECRET,
        trusted,
        ourAppId: OUR_APP,
        store: new MemoryLedgerStore(),
        github: async () => gh as unknown as RepoGitHub,
        log: () => {},
        reviews: { reviewers, prices: PRICES, dailyCapUsd: 1 },
        kickDrain: async (origin) => void kicked.push(origin),
      };
      expect((await handleWebhook(request(`d-${reviewers.length}`), deps)).status).toBe(200);
      expect(kicked).toEqual(reviewers.length ? ["https://preview.example.amplifyapp.com"] : []);
    }
  });

  it("without reviewers, a policy file that blocks on a scan still kicks the jobs route", async () => {
    const gh = new FakeGitHub();
    gh.pull = { ...gh.pull, repoPolicy: parseRepoPolicy("version: 1\nscans: {risky_patterns: block}\n") };
    const kicked: string[] = [];
    const store = new MemoryLedgerStore();
    const deps: WebhookDeps = {
      secret: SECRET,
      trusted,
      ourAppId: OUR_APP,
      store,
      github: async () => gh as unknown as RepoGitHub,
      log: () => {},
      reviews: { reviewers: [], prices: {}, dailyCapUsd: 1 },
      kickDrain: async (origin) => void kicked.push(origin),
    };
    expect((await handleWebhook(request("d-scan-only"), deps)).status).toBe(200);
    expect(store.reviewJobs).toHaveLength(1);
    expect(kicked).toEqual(["https://preview.example.amplifyapp.com"]);
  });
});

describe("review fixes from Codex's review of #21", () => {
  const SONNET = "au.anthropic.claude-sonnet-5-5";
  const prices: PriceTable = { ...PRICES, [SONNET]: { inputPerMillion: 3, outputPerMillion: 15 } };

  /** Like setup(), with the policy bound to the configured models, as the webhook builds it. */
  function boundSetup(reviewers: Reviewer[], reviews: Partial<ReviewConfig> = {}) {
    const store = new MemoryLedgerStore();
    const gh = new FakeGitHub();
    const config: ReviewConfig = { reviewers, model: passingModel(), prices, dailyCapUsd: 1, ...reviews };
    const policyOf = (c: ReviewConfig) => policyFromConfig(trusted, c.reviewers.length, c.reviewers.map((r) => r.modelId));
    const reconcile = (c: ReviewConfig = config) => reconcileGate(gh, 1, ledgerDecider(store, ref, policyOf(c)), OUR_APP);
    const review = (c: ReviewConfig = config, options: Parameters<typeof runReviewJobs>[1] = {}) => runReviewJobs({ store, github: async () => gh, reviews: c }, options);
    return { store, gh, config, reconcile, review, policyOf };
  }

  it("test_ac_114: replacing a reviewer with the same count after green starts a new revision and a new review (Codex P1)", async () => {
    const { store, gh, reconcile, review, config, policyOf } = boundSetup(REVIEWERS);
    await reconcile();
    await review();
    expect((await reconcile()).verdict).toBe("pass");

    const replaced: ReviewConfig = { ...config, reviewers: [{ modelId: SONNET, family: "anthropic" }, REVIEWERS[1]] };
    expect(policyVersion(policyOf(replaced))).not.toBe(policyVersion(policyOf(config)));
    expect((await reconcile(replaced)).verdict).toBe("pending");
    expect(store.reviewJobs.map((j) => j.revisionId)).toEqual([store.revisions[0].id, store.revisions[1].id]);
    await review(replaced);
    expect((await reconcile(replaced)).verdict).toBe("pending"); // reviewed, but CI from before the policy change doesn't count
    gh.runs.push({ id: 2, name: "verify", headSha: A, status: "completed", conclusion: "success", producerAppId: CI, startedAt: new Date(Date.now() + 1_000).toISOString() });
    expect((await reconcile(replaced)).verdict).toBe("pass");
  });

  it("test_ac_114: a review by a model the policy doesn't name never counts toward the quorum", () => {
    const policy = policyFromConfig(trusted, 2, [CLAUDE, NOVA]);
    const ci = { kind: "ci_check" as const, source: "verify", producerAppId: CI, attemptNum: 1, status: "pass" as const, blockingCount: 0, modelFamily: null, counts: true };
    const scan = (kind: "secret_scan" | "pattern_scan", source = "limpid-scanner") => ({ kind, source, producerAppId: null, attemptNum: 1, status: "pass" as const, blockingCount: 0, modelFamily: null, counts: true });
    const review = (modelId: string, family: "anthropic" | "amazon-nova") => ({ kind: "model_review" as const, source: family, producerAppId: null, attemptNum: 1, status: "pass" as const, blockingCount: 0, modelFamily: family, modelId, counts: true });
    const evidence = [ci, scan("secret_scan"), scan("pattern_scan"), scan("pattern_scan", "limpid-crypto"), review(SONNET, "anthropic"), review(NOVA, "amazon-nova")];
    expect(evaluateGate({ policy, evidence, signedOff: false }).decision).toBe("pending");
    expect(evaluateGate({ policy, evidence: [...evidence.slice(0, 4), review(CLAUDE, "anthropic"), review(NOVA, "amazon-nova")], signedOff: false }).decision).toBe("pass");
    // Without configured models the policy version is unchanged from before this fix.
    expect(policyVersion(policyFromConfig(trusted, 2))).toBe(policyVersion({ ...policyFromConfig(trusted, 2), reviewerModels: [] }));
  });

  it("test_ac_115: a job stopped by the budget waits for the next UTC day without using an attempt, then runs (Codex P1)", async () => {
    const { store, reconcile, review, config } = boundSetup(REVIEWERS);
    const day1 = new Date("2026-12-14T23:00:00Z");
    await reconcile();
    const estimate = estimateReviewCost(V3, REVIEWERS, prices);
    await store.reserveReviewBudget(1, "2026-12-14", 1 - estimate / 2, 1); // most of today's budget is gone
    const blocked = await review(config, { now: () => day1 });
    expect(blocked.deferred).toEqual([store.reviewJobs[0].id]);
    expect(store.reviewJobs[0]).toMatchObject({ status: "pending", attempts: 0, nextAttemptAt: new Date("2026-12-15T00:00:00Z") });
    expect((config.model as ReturnType<typeof passingModel>).calls).toBe(0);
    expect((await review(config, { now: () => new Date("2026-12-14T23:59:00Z") })).reviewed).toEqual([]); // not before then

    const next = await review(config, { now: () => new Date("2026-12-15T00:01:00Z") });
    expect(next.reviewed).toEqual([store.reviewJobs[0].id]);
    expect(store.reviewJobs[0].status).toBe("done");
    expect((await reconcile()).verdict).toBe("pass");
  });

  describe("T-025: running reviews hold the budget", () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const minutes = (n: number, from = now) => new Date(from.getTime() + n * 60_000);

    /** Two PRs' jobs; the first is leased at `at` and holds a reservation too big for the second to fit beside. */
    async function held(at = now) {
      const s = boundSetup(REVIEWERS);
      const other = await s.store.syncRevision({
        githubInstallationId: ref.githubInstallationId, accountLogin: ref.owner, githubRepoId: 99, fullName: `${ref.owner}/${ref.repo}`,
        prNumber: 2, headSha: "d".repeat(40), baseSha: BASE, policyVersion: "sha256:" + "e".repeat(64),
      });
      await s.store.enqueueReview(other.revisionId);
      const [holder] = await s.store.takeReviewJobs(at, new Date(at.getTime() + 120_000), 1);
      const estimate = estimateReviewCost(V3, REVIEWERS, prices);
      const day = at.toISOString().slice(0, 10);
      const reservation = (await s.store.reserveJobBudget(holder, day, 1 - estimate / 2, 1))!;
      await s.reconcile();
      const waiting = s.store.reviewJobs.find((j) => j.id !== holder.id)!;
      return { ...s, holder, reservation, waiting, day };
    }

    it("AC-001: the job retries in minutes without using an attempt, says why, and passes once they settle", async () => {
      const { store, reconcile, review, config, holder, reservation, waiting } = await held();
      const finish = vi.spyOn(store, "finishAttempt");
      expect((await review(config, { now: () => now })).deferred).toEqual([waiting.id]);
      expect(waiting).toMatchObject({ status: "pending", attempts: 0, nextAttemptAt: minutes(2), lastError: "running reviews hold the daily review budget" });
      expect(JSON.stringify(finish.mock.calls)).toContain("It can run again from 10:02 UTC");
      expect((config.model as ReturnType<typeof passingModel>).calls).toBe(0);
      expect((await reconcile()).verdict).not.toBe("pass");

      await store.settleJobSpend(holder.id, reservation, 0.003);
      await store.finishReviewJob(holder, 1, "done");
      expect((await review(config, { now: () => minutes(2) })).reviewed).toEqual([waiting.id]);
      expect((await reconcile()).verdict).toBe("pass");
    });

    it("AC-002: a job stopped by a dead run's reservation waits for the next UTC day", async () => {
      const { store, review, config, waiting, holder } = await held();
      // The holder died: its lease is over, and no other run has taken its job yet.
      const dead = store.reviewJobs.find((j) => j.id === holder.id)!;
      dead.leaseUntil = now;
      dead.nextAttemptAt = minutes(60);
      expect((await review(config, { now: () => now })).deferred).toEqual([waiting.id]);
      expect(waiting).toMatchObject({ attempts: 0, nextAttemptAt: new Date("2026-12-15T00:00:00Z"), lastError: "daily review budget reached" });
    });

    it.each([
      { dead: 0.8, live: 0.05, amount: 0.3, soon: false }, // the live run settling can't make room
      { dead: 0.8, live: 0, amount: 0.3, soon: false },
      { dead: 0.4, live: 0.5, amount: 0.3, soon: true },
    ])("AC-005: only what live runs hold counts as freeing up (dead $dead, live $live, needs $amount: $soon)", async ({ dead, live, amount, soon }) => {
      const store = new MemoryLedgerStore();
      const day = "2026-12-14";
      const reserve = async (prNumber: number, usd: number, leaseUntil: Date) => {
        const { revisionId } = await store.syncRevision({
          githubInstallationId: 42, accountLogin: "acme", githubRepoId: 99, fullName: "acme/demo",
          prNumber, headSha: String(prNumber).repeat(40), baseSha: BASE, policyVersion: "sha256:" + "e".repeat(64),
        });
        await store.enqueueReview(revisionId);
        const [job] = await store.takeReviewJobs(new Date(now.getTime() - 60_000), leaseUntil, 1);
        expect(await store.reserveJobBudget(job, day, usd, 1)).toEqual(expect.any(String));
        return job.installationId;
      };
      const installation = await reserve(1, dead, now);
      await reserve(2, live, minutes(1));
      expect(await store.reserveReviewBudget(installation, day, amount, 1)).toBe(false);
      expect(await store.budgetFreesSoon(installation, day, amount, 1, now)).toBe(soon);
    });

    it("AC-003: spend that leaves no room, or an overage, still waits for the next UTC day", async () => {
      const { store, review, config, holder, reservation, waiting, day } = await held();
      await store.settleJobSpend(holder.id, reservation, 0.99999);
      await review(config, { now: () => now, limit: 1 });
      expect(waiting).toMatchObject({ nextAttemptAt: new Date("2026-12-15T00:00:00Z"), lastError: "daily review budget reached" });
      const spend = store.spend.get(`${holder.installationId}:${day}`)!;
      Object.assign(spend, { costUsd: 0, overage: true });
      expect(await store.budgetFreesSoon(holder.installationId, day, 0.1, 1, now)).toBe(false);
    });

    it("AC-006: midnight passing during the refusal doesn't skip the new day", async () => {
      const before = new Date("2026-12-14T23:59:59.900Z");
      const { store, review, config, holder, reservation, waiting } = await held(before);
      await store.settleJobSpend(holder.id, reservation, 0.99999);
      let clock = before;
      const reserve = store.reserveJobBudget.bind(store);
      store.reserveJobBudget = async (...args) => {
        const result = await reserve(...args);
        clock = new Date("2026-12-15T00:00:00.100Z");
        return result;
      };
      await review(config, { now: () => clock, limit: 1 });
      expect(waiting.nextAttemptAt).toEqual(new Date("2026-12-15T00:00:00Z"));
    });

    it("AC-004: just before midnight UTC the retry is midnight, when a new budget starts", async () => {
      const late = new Date("2026-12-14T23:59:00Z");
      const { review, config, waiting } = await held(late);
      await review(config, { now: () => late });
      expect(waiting.nextAttemptAt).toEqual(new Date("2026-12-15T00:00:00Z"));
    });
  });

  it("test_ac_116: a review that can never fit the daily cap records why and is not retried forever", async () => {
    const { store, reconcile, review } = boundSetup(REVIEWERS, { dailyCapUsd: 0.000001 });
    await reconcile();
    const run = await review();
    expect(run.reviewed).toEqual([store.reviewJobs[0].id]);
    expect(store.reviewJobs[0].status).toBe("done");
    const reviews = (await store.snapshot(store.revisions[0].id)).evidence.filter((e) => e.kind === "model_review");
    expect(reviews.map((e) => e.status)).toEqual(["error", "error"]);
  });

  it("test_ac_117: actual spend never exceeds the reservation, even when every call is sent and never answered (Codex P1)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hanging: ReviewModel = { complete: () => new Promise(() => {}) };
      const { store, reconcile, review } = boundSetup(REVIEWERS, { model: hanging });
      await reconcile();
      const pending = review();
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
      const [spend] = [...store.spend.values()];
      const bound = estimateReviewCost(V3, REVIEWERS, prices);
      expect(spend.reservedUsd).toBeCloseTo(0, 9);
      expect(spend.costUsd).toBeGreaterThan(0); // the unanswered calls are metered, not free
      expect(spend.costUsd).toBeLessThanOrEqual(bound + 1e-9);
    } finally {
      vi.useRealTimers();
    }
  });

  it("test_ac_117: a run that dies after reserving leaves its reservation on the job; the next run counts it as spent", async () => {
    const { store, reconcile } = boundSetup(REVIEWERS);
    await reconcile();
    const now = new Date("2026-12-14T10:00:00Z");
    const [job] = await store.takeReviewJobs(now, new Date(now.getTime() + 1_000), 1);
    expect(await store.reserveJobBudget(job, "2026-12-14", 0.25, 1)).toEqual(expect.any(String)); // ...and the process dies
    const later = new Date(now.getTime() + 5_000);
    const [again] = await store.takeReviewJobs(later, new Date(later.getTime() + 120_000), 1);
    const second = await store.reserveJobBudget(again, "2026-12-14", 0.1, 1);
    const spend = store.spend.get(`${job.installationId}:2026-12-14`)!;
    expect(spend).toMatchObject({ reviews: 1 });
    expect(spend.costUsd).toBeCloseTo(0.25, 9);
    expect(spend.reservedUsd).toBeCloseTo(0.1, 9);
    expect(await store.settleJobSpend(again.id, second!, 0.05)).toBe(true);
    expect(await store.settleJobSpend(again.id, second!, 0.05)).toBe(false); // at most once
    expect(spend.costUsd).toBeCloseTo(0.3, 9);
    expect(spend.reservedUsd).toBeCloseTo(0, 9);
    await expect(store.reserveJobBudget(job, "2026-12-14", 0.1, 1)).rejects.toThrow(/not leased/); // the dead run's lease is gone
  });

  it("test_ac_117: a stale reservation id can't settle the job's newer reservation", async () => {
    const { store, reconcile } = boundSetup(REVIEWERS);
    await reconcile();
    const now = new Date("2026-12-14T10:00:00Z");
    const [job] = await store.takeReviewJobs(now, new Date(now.getTime() + 1_000), 1);
    const old = (await store.reserveJobBudget(job, "2026-12-14", 0.2, 1))!;
    const later = new Date(now.getTime() + 5_000);
    const [again] = await store.takeReviewJobs(later, new Date(later.getTime() + 120_000), 1);
    const fresh = (await store.reserveJobBudget(again, "2026-12-14", 0.1, 1))!;
    expect(await store.settleJobSpend(job.id, old, 0)).toBe(false); // the dead run finally settles: refused
    const spend = store.spend.get(`${job.installationId}:2026-12-14`)!;
    expect(spend.reservedUsd).toBeCloseTo(0.1, 9);
    expect(await store.settleJobSpend(job.id, fresh, 0.04)).toBe(true);
  });

  it("test_ac_114: the webhook's policy names the configured reviewer models", () => {
    expect(gatePolicyFor(trusted, { reviewers: REVIEWERS, prices, dailyCapUsd: 1 }).reviewerModels).toEqual([CLAUDE, NOVA]);
    expect(gatePolicyFor(trusted)).toEqual(policyFromTrusted(trusted));
  });
});
