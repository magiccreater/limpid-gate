/** T-029: whose AI keys a review job uses, from the environment to the request that is sent. */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealKey } from "../ai-keys/vault";
import { ledgerDecider } from "../gate/ledger-decider";
import type { PullSnapshot } from "../gate/reconcile";
import { gatePolicyFor } from "../github/webhook-handler";
import { MemoryLedgerStore, type RepoId } from "../ledger/store";
import { appReviewConfig } from "../server/deps";
import type { HostedService } from "./hosted";
import { NO_AI_KEY_RETRY_MS, runReviewJobs, UNAVAILABLE_RETRY_MS } from "./jobs";

const ULTRA = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";
const SUPER = "openrouter/nvidia/nemotron-3.5-super-vl:free";
const QWEN = "groq/qwen/qwen3.8-27b";
const NOVA = "apac.amazon.nova-pro-v1:0";
const CLAUDE = "au.anthropic.claude-haiku-5-5";
const HOSTED = `${ULTRA}|${SUPER},${QWEN}`;
const free = { inputPerMillion: 0, outputPerMillion: 0 };
const master = randomBytes(32);
const OPERATOR = 7;
const PASS = JSON.stringify({ verdict: "pass", summary: "ok", findings: [] });
const DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+run();\n";
const secret = (who: string, service: string) => ["test", who, service, "0123456789abcdef"].join("-");
const ENV: Record<string, string | undefined> = {
  LIMPID_REVIEWER_MODELS: HOSTED,
  LIMPID_MODEL_PRICES: JSON.stringify(Object.fromEntries([ULTRA, SUPER, QWEN, NOVA, CLAUDE].map((id) => [id, free]))),
  OPENROUTER_API_KEY: secret("operator", "OpenRouter"),
  GROQ_API_KEY: secret("operator", "Groq"),
  BEDROCK_REGION: "ap-southeast-2",
  LIMPID_OPERATOR_INSTALLATIONS: String(OPERATOR),
  LIMPID_KEY_ENCRYPTION_KEY: master.toString("base64"),
};

let store: MemoryLedgerStore;
let logged: string[];
let time: number;
let sent: { service: HostedService; model: string; key: string }[];
let respond: (model: string, key: string, init: RequestInit) => Response | Promise<Response>;
const bedrock = vi.fn(async () => { throw new Error("Bedrock was called"); });

const ok = (model: string, text = PASS) => Response.json({ model, choices: [{ finish_reason: "stop", message: { content: text } }], usage: { prompt_tokens: 100, completion_tokens: 10 } });

beforeEach(() => {
  store = new MemoryLedgerStore();
  logged = [];
  sent = [];
  time = Date.now() + 1_000;
  respond = (model) => ok(model);
  bedrock.mockClear();
  for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const key = new Headers(init.headers).get("authorization")!.replace(/^Bearer /, "");
    const { model } = JSON.parse(String(init.body));
    expect(String(init.body)).not.toContain(key);
    sent.push({ service: new URL(url).hostname === "openrouter.ai" ? "OpenRouter" : "Groq", model, key });
    return respond(model, key, init);
  });
});
afterEach(() => {
  // AC-297, after every scenario: nothing that is stored, published or logged holds a key.
  const kept = JSON.stringify([store.evidence, store.decisions, store.reviewJobs, store.jobs, [...store.keys]]) + logged.join("\n");
  for (const who of ["operator", "alice", "bob"]) for (const service of ["OpenRouter", "Groq"]) expect(kept).not.toContain(secret(who, service).slice(0, 16));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const save = (repo: RepoId, who: string, services: HostedService[] = ["OpenRouter", "Groq"]) =>
  Promise.all(services.map((s) => store.saveAiKey(repo, s, sealKey(master, repo, s, secret(who, s)))));

/** One pull request, with the gate and the review jobs run as the app runs them. */
function project(repo: RepoId, name = "acme/demo", env: Record<string, string | undefined> = {}) {
  const [owner, short] = name.split("/");
  const reviews = appReviewConfig(store, { ...ENV, ...env }, () => ({ send: bedrock }));
  const pull: PullSnapshot = { number: 1, state: "open", headSha: "a".repeat(40), baseSha: "b".repeat(40), isFork: false, baseRepoId: repo.githubRepoId, isPublic: true, repoPolicy: { kind: "ok", policy: { author: "openai" } } };
  const gh = { pull, installation: repo.githubInstallationId as number | null, diffs: 0 };
  const gate = async () => (await ledgerDecider(store, { githubInstallationId: repo.githubInstallationId, owner, repo: short }, gatePolicyFor([], reviews))(gh.pull, [])).kind;
  const client = { getPull: async () => gh.pull, compareDiff: async () => (gh.diffs++, DIFF), installation: async () => gh.installation };
  const run = () => runReviewJobs({ store, github: async () => client, reviews }, { now: () => new Date(time) });
  const reviewsOf = () => store.evidence.filter((e) => e.kind === "model_review" && store.revisions.find((r) => r.id === e.revisionId)!.githubRepoId === repo.githubRepoId);
  return { reviews, gh, gate, client, run, reviewsOf };
}
const ALICE = { githubInstallationId: 1, githubRepoId: 100 };
const BOB = { githubInstallationId: 2, githubRepoId: 200 };
const titles = (rows: { findings?: unknown }[]) => rows.map((e) => (e.findings as { title: string }[])[0]?.title);

describe("whose AI keys a review uses (T-029)", () => {
  it("AC-291: a listed installation uses the operator's keys, even with its own saved; an unlisted one only its own, backups included", async () => {
    const listed = { githubInstallationId: OPERATOR, githubRepoId: 700 };
    await save(listed, "bob");
    const ours = project(listed);
    await ours.gate();
    expect((await ours.run()).reviewed).toHaveLength(1);
    expect(sent.map((s) => s.key).sort()).toEqual([secret("operator", "Groq"), secret("operator", "OpenRouter")]);
    expect(await ours.gate()).toBe("pass");

    sent = [];
    respond = (model) => (`openrouter/${model}` === ULTRA ? new Response("{}", { status: 429 }) : ok(model));
    await save(ALICE, "alice");
    const theirs = project(ALICE);
    await theirs.gate();
    expect((await theirs.run()).reviewed).toHaveLength(1);
    expect(sent).toHaveLength(3); // the reviewer, its backup and the other reviewer
    for (const s of sent) expect(s.key).toBe(secret("alice", s.service));
    expect(await theirs.gate()).toBe("pass");
  });

  describe("AC-290: an unlisted installation never uses the operator's keys or Bedrock", () => {
    const saved: Record<string, () => Promise<unknown>> = {
      none: async () => {},
      one: () => save(ALICE, "alice", ["Groq"]),
      "another repository's": () => save({ ...ALICE, githubRepoId: 101 }, "bob"),
      "another installation's": () => save({ ...ALICE, githubInstallationId: OPERATOR }, "bob"),
      undecryptable: async () => { for (const s of ["OpenRouter", "Groq"] as const) await store.saveAiKey(ALICE, s, sealKey(randomBytes(32), ALICE, s, secret("alice", s))); },
      both: () => save(ALICE, "alice"),
    };
    const envs: Record<string, Record<string, string | undefined>> = {
      "listed: another": {},
      "listed: nobody (AC-293)": { LIMPID_OPERATOR_INSTALLATIONS: undefined },
      "no master key": { LIMPID_KEY_ENCRYPTION_KEY: undefined },
      "a broken master key": { LIMPID_KEY_ENCRYPTION_KEY: "short" },
      "Bedrock reviewers": { LIMPID_REVIEWER_MODELS: `${NOVA},${CLAUDE}` },
      "a mix with Bedrock": { LIMPID_REVIEWER_MODELS: `${NOVA},${QWEN}` },
    };
    for (const [envName, env] of Object.entries(envs)) {
      it.each(Object.keys(saved))(`${envName}; keys saved: %s`, async (which) => {
        await saved[which]();
        const p = project(ALICE, "acme/demo", env);
        await p.gate();
        const run = await p.run();
        expect(bedrock).not.toHaveBeenCalled();
        const usable = which === "both" && !("LIMPID_KEY_ENCRYPTION_KEY" in env) && !("LIMPID_REVIEWER_MODELS" in env);
        expect(sent.map((s) => s.key).sort()).toEqual(usable ? [secret("alice", "Groq"), secret("alice", "OpenRouter")] : []);
        expect(await p.gate()).toBe(usable ? "pass" : "fail");
        expect(run[usable ? "reviewed" : "deferred"]).toHaveLength(1);
        if (!usable) expect(titles(p.reviewsOf())).toEqual(["AI key missing", "AI key missing"]);
        if ("LIMPID_REVIEWER_MODELS" in env) expect(JSON.stringify(p.reviewsOf()[0].findings)).toContain("Amazon Bedrock");
      });
    }
  });

  it("the operator's Bedrock still reviews a listed installation", async () => {
    const p = project({ githubInstallationId: OPERATOR, githubRepoId: 700 }, "acme/demo", { LIMPID_REVIEWER_MODELS: `${NOVA},${CLAUDE}` });
    await p.gate();
    await p.run();
    expect(bedrock).toHaveBeenCalledTimes(2);
  });

  it("AC-293: a bad LIMPID_OPERATOR_INSTALLATIONS throws, even with no reviewers", () => {
    for (const bad of ["acme", "1,", "0", "-7", "*"]) expect(() => appReviewConfig(store, { LIMPID_OPERATOR_INSTALLATIONS: bad })).toThrow(/LIMPID_OPERATOR_INSTALLATIONS/);
  });

  it("AC-292: with one key missing nothing is sent; the error is recorded once; the first run after saving it reviews the change", async () => {
    await save(ALICE, "alice", ["OpenRouter"]);
    const p = project(ALICE);
    await p.gate();
    expect((await p.run()).deferred).toHaveLength(1);
    expect(store.reviewJobs[0]).toMatchObject({ status: "pending", attempts: 0, nextAttemptAt: new Date(time + NO_AI_KEY_RETRY_MS) });
    expect(titles(p.reviewsOf())).toEqual(["AI key missing", "AI key missing"]);
    expect(await store.invalidReviews(store.revisions[0].id)).toEqual([]); // not a final error
    expect(p.reviewsOf().map((e) => e.status)).toEqual(["error", "error"]);
    const evidence = store.evidence.length;
    for (let hour = 0; hour < 8; hour++) {
      time += NO_AI_KEY_RETRY_MS - 1;
      expect((await p.run()).deferred).toHaveLength(0); // not due yet
      time += 1;
      expect((await p.run()).deferred).toHaveLength(1);
      expect(await p.gate()).toBe("fail");
    }
    expect(store.evidence).toHaveLength(evidence); // neither the error nor the scans again
    expect(p.gh.diffs).toBe(1);
    expect(sent).toEqual([]);
    expect(store.reviewJobs[0].attempts).toBe(0);

    await save(ALICE, "alice", ["Groq"]);
    time += NO_AI_KEY_RETRY_MS;
    expect((await p.run()).reviewed).toHaveLength(1);
    expect(sent.map((s) => s.key).sort()).toEqual([secret("alice", "Groq"), secret("alice", "OpenRouter")]);
    expect(await p.gate()).toBe("pass");
  });

  it("AC-292: a key deleted between queueing and running, or between two runs, is not used", async () => {
    await save(ALICE, "alice");
    const p = project(ALICE);
    await p.gate();
    await store.deleteAiKey(ALICE, "Groq");
    expect((await p.run()).deferred).toHaveLength(1);
    expect(sent).toEqual([]);

    await save(ALICE, "alice");
    respond = (model) => (`groq/${model}` === QWEN ? new Response("{}", { status: 429 }) : ok(model));
    time += NO_AI_KEY_RETRY_MS;
    expect((await p.run()).retried).toHaveLength(1); // Nemotron passed, Groq was over its limit
    await store.deleteAiKey(ALICE, "Groq");
    sent = [];
    time += UNAVAILABLE_RETRY_MS[0];
    expect((await p.run()).deferred).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(await p.gate()).toBe("fail");
    respond = (model) => ok(model);
    await save(ALICE, "alice", ["Groq"]);
    time += NO_AI_KEY_RETRY_MS;
    expect((await p.run()).reviewed).toHaveLength(1);
    expect(sent.map((s) => s.service)).toEqual(["Groq"]); // the pass still stands
    expect(await p.gate()).toBe("pass");
  });

  it("AC-292: a reviewer's fail is still final after the keys go missing and come back", async () => {
    await save(ALICE, "alice", ["OpenRouter"]);
    const p = project(ALICE);
    await p.gate();
    await p.run();
    const { evidenceId } = await store.startAttempt(store.revisions[0].id, "model_review", "qwen", QWEN);
    await store.finishAttempt(evidenceId, { status: "fail", blockingCount: 1, findings: [] });
    await save(ALICE, "alice");
    time += NO_AI_KEY_RETRY_MS;
    expect((await p.run()).reviewed).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(await p.gate()).toBe("fail");
  });

  it("AC-291: two repositories in one process, one config and one run never get each other's keys", async () => {
    await save(ALICE, "alice");
    await save(BOB, "bob");
    const a = project(ALICE, "acme/one");
    const b = project(BOB, "acme/two");
    const listed = project({ githubInstallationId: OPERATOR, githubRepoId: 700 }, "acme/three");
    for (const p of [a, b, listed]) await p.gate();
    const holders = new Map<string, Set<string>>();
    let current = "";
    respond = (model, key) => {
      holders.set(current, (holders.get(current) ?? new Set()).add(key));
      return ok(model);
    };
    const clients: Record<string, typeof a> = { one: a, two: b, three: listed };
    const run = await runReviewJobs({ store, github: async (_i, _o, repo) => ((current = repo), clients[repo].client), reviews: a.reviews }, { now: () => new Date(time), limit: 3 });
    expect(run.reviewed).toHaveLength(3);
    expect(Object.fromEntries([...holders].map(([k, v]) => [k, [...v].sort()]))).toEqual({
      one: [secret("alice", "Groq"), secret("alice", "OpenRouter")],
      two: [secret("bob", "Groq"), secret("bob", "OpenRouter")],
      three: [secret("operator", "Groq"), secret("operator", "OpenRouter")],
    });
    // The operator's repository first must not lend its client to the next one either.
    expect(await a.reviews.modelFor!({ githubInstallationId: OPERATOR, githubRepoId: 1 })).toEqual({ model: a.reviews.model });
    expect(await a.reviews.modelFor!({ githubInstallationId: 3, githubRepoId: 1 })).toHaveProperty("missing");
  });

  it("AC-291: keys follow GitHub's repository id through a rename, not the name", async () => {
    await save(ALICE, "alice");
    const p = project(ALICE, "acme/old");
    await p.gate();
    // The name now belongs to a different repository, which has no keys.
    p.gh.pull = { ...p.gh.pull, baseRepoId: 101 };
    expect((await p.run()).deferred).toHaveLength(1);
    expect(sent).toEqual([]);
    p.gh.pull = { ...p.gh.pull, baseRepoId: 100 };
    time += NO_AI_KEY_RETRY_MS;
    expect((await p.run()).reviewed).toHaveLength(1);
    expect(new Set(sent.map((s) => s.key))).toEqual(new Set([secret("alice", "Groq"), secret("alice", "OpenRouter")]));
  });

  it.each([["another installation", 2], ["no installation", null]])("AC-290: a repository transferred to %s gets neither the operator's keys nor the ones it had", async (_name, now) => {
    for (const from of [{ githubInstallationId: OPERATOR, githubRepoId: 700 }, ALICE]) {
      store = new MemoryLedgerStore();
      await save(from, "alice");
      const p = project(from);
      await p.gate();
      p.gh.installation = now;
      expect((await p.run()).retried).toHaveLength(1);
      expect(sent).toEqual([]);
      expect(await p.gate()).not.toBe("pass");
    }
    // Under its new installation the same repository starts without keys.
    const moved = project({ ...ALICE, githubInstallationId: 2 });
    await moved.gate();
    await moved.run();
    expect(sent).toEqual([]);
  });

  it("a private repository is told so, not asked for keys, and nothing is sent with or without them", async () => {
    for (const keys of [false, true]) {
      store = new MemoryLedgerStore();
      if (keys) await save(ALICE, "alice");
      const p = project(ALICE);
      p.gh.pull = { ...p.gh.pull, isPublic: false };
      await p.gate();
      expect((await p.run()).reviewed).toHaveLength(1);
      expect(titles(p.reviewsOf())).toEqual(["Private repository not sent", "Private repository not sent"]);
      expect(sent).toEqual([]);
    }
  });

  it("jobs that only wait for keys don't use up a drain: the review behind them still runs", async () => {
    const waiting = [1, 2, 3].map((n) => project({ githubInstallationId: 50 + n, githubRepoId: 500 + n }, `acme/w${n}`));
    const listed = project({ githubInstallationId: OPERATOR, githubRepoId: 700 }, "acme/ours");
    const byName: Record<string, typeof listed> = { w1: waiting[0], w2: waiting[1], w3: waiting[2], ours: listed };
    for (const p of Object.values(byName)) await p.gate();
    const run = await runReviewJobs({ store, github: async (_i, _o, repo) => byName[repo].client, reviews: listed.reviews }, { now: () => new Date(time) });
    expect(run).toMatchObject({ deferred: [expect.any(Number), expect.any(Number), expect.any(Number)], reviewed: [expect.any(Number)] });
    expect(await listed.gate()).toBe("pass");
  });

  it("AC-297: nothing a service or fetch says about a key is kept", async () => {
    await save(ALICE, "alice");
    const p = project(ALICE);
    const cases: Record<string, (model: string, key: string) => Response> = {
      "a refusal that quotes it": (_m, key) => new Response(JSON.stringify({ error: { message: `Incorrect API key: ${key}` } }), { status: 401 }),
      "a bad request that quotes it": (_m, key) => new Response(key, { status: 400 }),
      "a reply that isn't JSON": (_m, key) => new Response(key),
      "fetch quoting the header": (_m, key) => { throw new TypeError(`"Bearer ${key}" is an invalid header value`); },
      "another model's name": (_m, key) => ok(key),
      "text that isn't a verdict": (model, key) => ok(model, key),
      "a finding that quotes it": (model, key) => ok(model, JSON.stringify({ verdict: "fail", summary: key, findings: [{ severity: "high", file: "a.ts", line: 1, title: key, detail: key, blocking: true }] })),
    };
    for (const [i, answer] of Object.values(cases).entries()) {
      sent = [];
      respond = answer;
      p.gh.pull = { ...p.gh.pull, headSha: String(i).repeat(40) };
      await p.gate();
      await p.run();
      expect(sent.length).toBeGreaterThan(0);
      expect(await p.gate()).toBe("fail");
    }
    // The afterEach looks for the keys in everything recorded above.
    expect(store.evidence.filter((e) => e.kind === "model_review").length).toBeGreaterThanOrEqual(14);
  });

  it("AC-297: a job stopped in the middle of a request keeps no trace of the key", async () => {
    await save(ALICE, "alice");
    const p = project(ALICE);
    await p.gate();
    respond = (_model, key, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error(`aborted: Bearer ${key}`))));
    const run = await runReviewJobs({ store, github: async () => p.client, reviews: p.reviews }, { budgetMs: 300 });
    expect(run.reviewed).toHaveLength(0);
    expect(sent.length).toBeGreaterThan(0);
    expect(await p.gate()).not.toBe("pass");
  });
});
