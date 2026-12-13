import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateGate } from "../gate/evaluate";
import { MAX_ATTEMPTS } from "../gate/jobs";
import { ledgerDecider } from "../gate/ledger-decider";
import { needsReview, policyFromConfig, policyVersion } from "../gate/policy";
import { reconcileGate, type GateGitHub, type PullSnapshot } from "../gate/reconcile";
import type { ObservedCheckRun, SpikeVerdict } from "../gate/spike";
import { compareDiff, MAX_DIFF_BYTES } from "../github/app";
import { createHmac } from "node:crypto";
import { handleWebhook, type RepoGitHub, type WebhookDeps } from "../github/webhook-handler";
import { MemoryLedgerStore } from "../ledger/store";
import { reviewConfig } from "../server/deps";
import type { PriceTable } from "./cost";
import { estimateReviewCost, runReviewJobs, type ReviewConfig } from "./jobs";
import type { ReviewModel, Reviewer } from "./types";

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
      ["model_review", "anthropic", "pass"],
      ["model_review", "amazon-nova", "pass"],
    ]);
    expect((config.model as ReturnType<typeof passingModel>).calls).toBe(2);
    expect(store.jobs.filter((j) => j.status === "pending")).toHaveLength(1); // a reconcile was queued
    expect((await reconcile()).verdict).toBe("pass");
    expect(store.reviewJobs[0].status).toBe("done");
  });

  it("test_ac_103: demo v2 fails the gate even with both reviewers saying pass (the secret scan blocks)", async () => {
    const { gh, reconcile, review } = setup();
    gh.diff = V2;
    await reconcile();
    await review();
    expect((await reconcile()).verdict).toBe("fail");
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
    const tokensIn = Math.ceil((V3.length + 3_000) / 3);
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
    expect(reviewConfig({})).toEqual({ reviewers: [], prices: {}, dailyCapUsd: 1 });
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
});
