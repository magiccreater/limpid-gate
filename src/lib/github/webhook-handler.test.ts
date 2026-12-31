import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MemoryLedgerStore } from "../ledger/store";
import { MAX_ATTEMPTS, backoffMs, runReconcileJobs, LEASE_MS, DEFAULT_BUDGET_MS, WEBHOOK_BUDGET_MS } from "../gate/jobs";
import { GATE_CHECK_NAME, type PullSnapshot } from "../gate/reconcile";
import { parseTrustedChecks, type ObservedCheckRun, type SpikeVerdict } from "../gate/spike";
import { drainAuth } from "../server/drain-auth";
import { handleWebhook, jobRunner, type RepoGitHub, type WebhookDeps } from "./webhook-handler";

const SECRET = "test-webhook-secret";
const OUR_APP = 777;
const CI = 15368;
const A = "a".repeat(40);
const BASE = "b".repeat(40);
const INSTALL = 42;

/** In-memory GitHub for one repo: one PR, check runs, publishes (optionally failing). */
class FakeRepo implements RepoGitHub {
  nextId = 1;
  runs: ObservedCheckRun[] = [];
  pull: PullSnapshot = { number: 1, state: "open", headSha: A, isFork: false, baseSha: BASE, baseRepoId: 99 };
  published: { sha: string; verdict: SpikeVerdict["kind"] }[] = [];
  failPublishes = 0;
  failGetPull = 0;
  calls = 0;

  addCi(sha: string, conclusion: string | null, status = "completed") {
    this.runs.push({ id: this.nextId++, name: "verify", headSha: sha, status, conclusion, producerAppId: CI });
  }
  gate() {
    return this.runs.filter((r) => r.name === GATE_CHECK_NAME && r.headSha === this.pull.headSha).sort((a, b) => b.id - a.id)[0];
  }
  async getPull() {
    this.calls++;
    if (this.failGetPull > 0) {
      this.failGetPull--;
      throw new Error("GitHub GET /pulls/1 failed: 502 Bad Gateway");
    }
    return { ...this.pull };
  }
  async listCheckRuns(sha: string) {
    this.calls++;
    const runs = this.runs.filter((r) => r.headSha === sha).map((r) => ({ ...r }));
    return { runs, complete: true, totalCount: runs.length };
  }
  async openPullsForCommit(sha: string) {
    this.calls++;
    return this.pull.headSha === sha ? [this.pull.number] : [];
  }
  async publish(sha: string, verdict: SpikeVerdict) {
    this.calls++;
    if (this.failPublishes > 0) {
      this.failPublishes--;
      throw new Error("GitHub POST /check-runs failed: 503");
    }
    this.published.push({ sha, verdict: verdict.kind });
    this.runs.push({
      id: this.nextId++,
      name: GATE_CHECK_NAME,
      headSha: sha,
      status: verdict.kind === "pending" ? "in_progress" : "completed",
      conclusion: verdict.kind === "pending" ? null : verdict.kind === "pass" ? "success" : "failure",
      producerAppId: OUR_APP,
    });
  }
}

function setup() {
  const store = new MemoryLedgerStore();
  const gh = new FakeRepo();
  const logs: Record<string, unknown>[] = [];
  const deps: WebhookDeps = {
    secret: SECRET,
    trusted: parseTrustedChecks(`${CI}:verify`),
    ourAppId: OUR_APP,
    store,
    github: async () => gh,
    log: (e) => logs.push(e),
  };
  return { store, gh, deps, logs };
}

function delivery(id: string, event: string, payload: object, secret = SECRET) {
  const body = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  return new Request("http://localhost/api/github/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": id, "x-hub-signature-256": sig },
    body,
  });
}

const repo = { name: "demo", owner: { login: "acme" } };
const prOpened = { action: "opened", installation: { id: INSTALL }, repository: repo, pull_request: { number: 1 } };
const ciCompleted = (sha: string) => ({
  action: "completed",
  installation: { id: INSTALL },
  repository: repo,
  check_run: { name: "verify", head_sha: sha, app: { id: CI }, pull_requests: [{ number: 1 }] },
});
/** A clock past any backoff, so every pending job is due. */
const later = () => new Date(Date.now() + 10 * 60_000);

describe("handleWebhook (T-006)", () => {
  it("AC-141: a GitHub Actions check only the policy file requires still triggers a reconcile; another app's doesn't", async () => {
    const { gh, deps } = setup();
    deps.trusted = [];
    gh.pull.repoPolicy = { kind: "ok", policy: { requiredCiChecks: ["test"] } };
    gh.runs.push({ id: gh.nextId++, name: "test", headSha: A, status: "completed", conclusion: "success", producerAppId: CI });
    const event = { ...ciCompleted(A), check_run: { ...ciCompleted(A).check_run, name: "test" } };
    const other = { ...event, check_run: { ...event.check_run, app: { id: 4242 } } };
    expect(await (await handleWebhook(delivery("p-0", "check_run", other), deps)).json()).toMatchObject({ ignored: "not a trusted check event" });
    expect((await handleWebhook(delivery("p-1", "check_run", event), deps)).status).toBe(200);
    expect(gh.published.map((p) => p.verdict)).toEqual(["pass"]);
  });

  it("test_ac_001: the same delivery twice is processed once (adversarial test 11)", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");

    expect((await handleWebhook(delivery("d-1", "pull_request", prOpened), deps)).status).toBe(200);
    const callsAfterFirst = gh.calls;
    expect(gh.published).toEqual([{ sha: A, verdict: "pass" }]);

    const second = await handleWebhook(delivery("d-1", "pull_request", prOpened), deps);
    expect(await second.json()).toEqual({ ok: true, duplicate: true });
    expect(gh.calls).toBe(callsAfterFirst);
    expect(store.jobs).toHaveLength(1);
    expect(store.deliveries.get("d-1")).toMatchObject({ status: "processed", attempts: 1 });
  });

  it("test_ac_002: a failed delivery is recorded and its job queued; GitHub's redelivery repairs it", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    gh.failGetPull = 1;

    const failed = await handleWebhook(delivery("d-2", "pull_request", prOpened), deps);
    expect(failed.status).toBe(500);
    expect(store.deliveries.get("d-2")).toMatchObject({ status: "failed", attempts: 1 });
    expect(store.deliveries.get("d-2")?.lastError).toMatch(/not done/);
    expect(store.jobs[0]).toMatchObject({ status: "pending", attempts: 1 });
    expect(store.jobs[0].lastError).toMatch(/502/);

    // The redelivery makes the backed-off job due again and runs it.
    const redelivered = await handleWebhook(delivery("d-2", "pull_request", prOpened), deps);
    expect(redelivered.status).toBe(200);
    expect(store.deliveries.get("d-2")).toMatchObject({ status: "processed", attempts: 2, lastError: null });
    expect(store.jobs).toHaveLength(1);
    expect(store.jobs[0]).toMatchObject({ status: "done", attempts: 2 });
    expect(gh.published).toEqual([{ sha: A, verdict: "pass" }]);
  });

  it("test_ac_003: the job is queued before GitHub is called, and one pending job is kept per PR", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    const order: string[] = [];
    const enqueue = store.enqueueReconcile.bind(store);
    store.enqueueReconcile = async (pr) => {
      order.push("enqueue");
      return enqueue(pr);
    };
    const getPull = gh.getPull.bind(gh);
    gh.getPull = async () => {
      order.push("github");
      return getPull();
    };
    await handleWebhook(delivery("d-3", "pull_request", prOpened), deps);
    expect(order[0]).toBe("enqueue");
    expect(order).toContain("github");
    expect(store.jobs[0]).toMatchObject({ status: "done", prNumber: 1, githubInstallationId: INSTALL, owner: "acme", repo: "demo" });

    // Two failing deliveries for the same PR share one pending job.
    gh.failGetPull = 2;
    await handleWebhook(delivery("d-3b", "check_run", ciCompleted(A)), deps);
    await handleWebhook(delivery("d-3c", "check_run", ciCompleted(A)), deps);
    expect(store.jobs.filter((j) => j.status === "pending")).toHaveLength(1);
    expect(store.jobs).toHaveLength(2);
  });

  it("test_ac_004: an older verdict can never be replayed over a newer one for the same head (code-reviewer high)", async () => {
    const { store, gh, deps } = setup();
    // 1. CI passes, but publishing "pass" fails: the PR's job waits to retry.
    gh.addCi(A, "success");
    gh.failPublishes = 1;
    expect((await handleWebhook(delivery("d-4a", "pull_request", prOpened), deps)).status).toBe(500);
    expect(gh.published).toEqual([]);
    // 2. A trusted check fails on the same head; its webhook runs the PR's job: "fail" is published.
    gh.addCi(A, "failure");
    expect((await handleWebhook(delivery("d-4b", "check_run", ciCompleted(A)), deps)).status).toBe(200);
    expect(gh.gate()?.conclusion).toBe("failure");
    // 3. A later retry or drain reads current state: still "fail", and "pass" is never sent.
    await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 });
    await runReconcileJobs(store, jobRunner(deps), { now: later });
    expect(gh.published.map((p) => p.verdict)).toEqual(["fail"]);
    expect(gh.gate()?.conclusion).toBe("failure");
  });

  it("T-023 AC-007: a re-check applies new server rules to an open PR that nothing else touched", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    await handleWebhook(delivery("d-r1", "pull_request", prOpened), deps);
    expect(gh.gate()?.conclusion).toBe("success");
    // The server now requires another check. No event arrives.
    const stricter = { ...deps, trusted: parseTrustedChecks(`${CI}:verify,${CI}:security`) };
    expect(await store.enqueueRechecks(new Date(Date.now() - 60_000), 5)).toBe(0); // checked just now
    for (const none of [0, -1]) expect(await store.enqueueRechecks(new Date(Date.now() + 60_000), none)).toBe(0);
    expect(await store.enqueueRechecks(new Date(Date.now() + 60_000), 5)).toBe(1);
    expect(await store.enqueueRechecks(new Date(Date.now() + 60_000), 5)).toBe(0); // already queued
    await runReconcileJobs(store, jobRunner(stricter), { now: later });
    expect(gh.gate()?.conclusion).not.toBe("success");
  });

  it("T-023 AC-008: a closed PR isn't re-checked until it is reopened", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    await handleWebhook(delivery("d-c1", "pull_request", prOpened), deps);
    const soon = new Date(Date.now() + 60_000);
    gh.pull.state = "closed";
    // The close event was missed, so the first re-check finds out.
    expect(await store.enqueueRechecks(soon, 5)).toBe(1);
    await runReconcileJobs(store, jobRunner(deps), { now: later });
    expect(await store.enqueueRechecks(soon, 5)).toBe(0);
    gh.pull.state = "open";
    await handleWebhook(delivery("d-c2", "pull_request", prOpened), deps);
    expect(await store.enqueueRechecks(soon, 5)).toBe(1);
  });

  it("T-023 AC-008: a run past its lease can't mark a reopened PR closed", async () => {
    const { store, gh, deps } = setup();
    await handleWebhook(delivery("d-s1", "pull_request", prOpened), deps);
    gh.pull.state = "closed";
    const job = { id: 1, githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1, attempts: 0, leaseToken: "t", leaseUntil: later() };
    const close = vi.spyOn(store, "closePull");
    const ok = { deadline: Date.now() + 5_000, signal: new AbortController().signal, assertCanPublish: () => {} };
    await expect(jobRunner(deps).run(job, { ...ok, assertCanPublish: () => { throw new Error("lease lost"); } })).rejects.toThrow("lease lost");
    await expect(jobRunner(deps).run(job, { ...ok, signal: AbortSignal.abort(new Error("past deadline")) })).rejects.toThrow("past deadline");
    expect(close).not.toHaveBeenCalled();
    await jobRunner(deps).run(job, ok);
    expect(close).toHaveBeenCalledExactlyOnceWith(INSTALL, 99, 1);
  });

  it("a deferred job is retried by the drain and ends in GitHub's current state", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    gh.failPublishes = 1;
    await handleWebhook(delivery("d-5", "pull_request", prOpened), deps);
    const r = await runReconcileJobs(store, jobRunner(deps), { now: later });
    expect(r.done).toEqual([1]);
    expect(gh.gate()?.conclusion).toBe("success");
  });

  it("rejects a bad signature before touching the ledger, and a missing delivery id", async () => {
    const { store, deps } = setup();
    expect((await handleWebhook(delivery("d-6", "pull_request", prOpened, "wrong-secret"), deps)).status).toBe(401);
    const noId = delivery("x", "pull_request", prOpened);
    noId.headers.delete("x-github-delivery");
    expect((await handleWebhook(noId, deps)).status).toBe(400);
    expect(store.deliveries.size).toBe(0);
  });

  it("records ignored events as processed, so a redelivery is a cheap duplicate", async () => {
    const { store, gh, deps } = setup();
    const closed = { ...prOpened, action: "closed" };
    expect(await (await handleWebhook(delivery("d-7", "pull_request", closed), deps)).json()).toMatchObject({ ignored: "closed" });
    expect(store.deliveries.get("d-7")?.status).toBe("processed");
    expect(await (await handleWebhook(delivery("d-7", "pull_request", closed), deps)).json()).toEqual({ ok: true, duplicate: true });
    expect(gh.calls).toBe(0);
  });

  it("AC-303: uninstalling the App deletes that installation's AI keys, once the signature is checked, and nothing else", async () => {
    const { store, gh, deps } = setup();
    await handleWebhook(delivery("d-1", "pull_request", prOpened), deps);
    const calls = gh.calls;
    const kept = () => JSON.stringify([store.revisions, store.evidence, store.decisions]);
    const before = kept();
    for (const [githubInstallationId, githubRepoId] of [[INSTALL, 99], [INSTALL, 100], [4, 99], [421, 99]]) await store.saveAiKey({ githubInstallationId, githubRepoId }, "Groq", "v1:x");
    const gone = { action: "deleted", installation: { id: INSTALL } };
    expect((await handleWebhook(delivery("d-2", "installation", gone, "wrong"), deps)).status).toBe(401);
    for (const action of ["created", "suspend", "new_permissions_accepted"]) await handleWebhook(delivery(`d-${action}`, "installation", { ...gone, action }), deps);
    await handleWebhook(delivery("d-3", "installation_repositories", gone), deps);
    expect(store.keys.size).toBe(4);

    const failed = vi.spyOn(store, "deleteInstallationKeys").mockRejectedValueOnce(new Error("database is down"));
    expect((await handleWebhook(delivery("d-4", "installation", gone), deps)).status).toBe(500); // so GitHub's redelivery repairs it
    failed.mockRestore();
    expect((await handleWebhook(delivery("d-4", "installation", gone), deps)).status).toBe(200);
    expect((await handleWebhook(delivery("d-5", "installation", gone), deps)).status).toBe(200);
    expect([...store.keys.keys()]).toEqual(["4:99:Groq", "421:99:Groq"]);
    expect(kept()).toBe(before);
    expect(gh.calls).toBe(calls);
  });

  it("AC-303: removing repositories from the App deletes their AI keys, and no others", async () => {
    const { store, deps } = setup();
    for (const [githubInstallationId, githubRepoId] of [[INSTALL, 99], [INSTALL, 100], [INSTALL, 101], [4, 99]]) await store.saveAiKey({ githubInstallationId, githubRepoId }, "Groq", "v1:x");
    const event = { action: "removed", installation: { id: INSTALL }, repositories_removed: [{ id: 99 }, { id: 100 }] };
    expect((await handleWebhook(delivery("d-1", "installation_repositories", event, "wrong"), deps)).status).toBe(401);
    await handleWebhook(delivery("d-2", "installation_repositories", { ...event, action: "added" }), deps);
    await handleWebhook(delivery("d-3", "installation_repositories", { ...event, repositories_removed: [] }), deps);
    await handleWebhook(delivery("d-4", "installation_repositories", { ...event, repositories_removed: undefined }), deps);
    expect(store.keys.size).toBe(4);
    expect((await handleWebhook(delivery("d-5", "installation_repositories", event), deps)).status).toBe(200);
    expect([...store.keys.keys()]).toEqual([`${INSTALL}:101:Groq`, "4:99:Groq"]);
  });

  it("AC-301: GitHub's reopened event lets a review that had given up run again; other events don't", async () => {
    const { store, deps } = setup();
    deps.reviews = { reviewers: [{ modelId: "test/a", family: "nvidia" }, { modelId: "test/b", family: "qwen" }], prices: {}, dailyCapUsd: 1 };
    const event = (id: string, action: string) => delivery(id, "pull_request", { ...prOpened, action, repository: { ...repo, id: 99 } });
    await handleWebhook(event("d-1", "opened"), deps);
    expect(store.reviewJobs).toHaveLength(1);
    Object.assign(store.reviewJobs[0], { status: "dead", attempts: 5 });
    await handleWebhook(event("d-2", "edited"), deps);
    expect(store.reviewJobs[0].status).toBe("dead");
    expect((await handleWebhook(event("d-3", "reopened"), deps)).status).toBe(200);
    expect(store.reviewJobs).toEqual([expect.objectContaining({ status: "pending", attempts: 0 })]);
  });

  it("ledger failures: a claim that throws answers 500 and is logged; a finish that throws after the work still answers 200", async () => {
    const { store, gh, deps, logs } = setup();
    gh.addCi(A, "success");
    store.claimDelivery = async () => {
      throw new Error("ledger down");
    };
    expect((await handleWebhook(delivery("d-8", "pull_request", prOpened), deps)).status).toBe(500);
    expect(logs.at(-1)).toMatchObject({ stage: "claim", error: "ledger down" });
    expect(gh.calls).toBe(0);

    const s2 = setup();
    s2.gh.addCi(A, "success");
    s2.store.finishDelivery = async () => {
      throw new Error("write failed");
    };
    expect((await handleWebhook(delivery("d-9", "pull_request", prOpened), s2.deps)).status).toBe(200);
    expect(s2.logs.some((l) => l.stage === "finish-ok")).toBe(true);
    expect(s2.gh.published).toEqual([{ sha: A, verdict: "pass" }]);
  });

  it("a failure is never recorded over a processed delivery", async () => {
    const { store } = setup();
    await store.claimDelivery("d-11", "pull_request");
    await store.finishDelivery("d-11", { ok: true });
    await store.finishDelivery("d-11", { ok: false, error: "late failure from a racing request" });
    expect(store.deliveries.get("d-11")).toMatchObject({ status: "processed", lastError: null });
  });

  it("a burst of deliveries for one PR: all answer 200, one job, covered by whichever run holds it", async () => {
    const { store, gh, deps, logs } = setup();
    gh.addCi(A, "success");
    // Slow GitHub, so the deliveries really overlap.
    const getPull = gh.getPull.bind(gh);
    gh.getPull = async () => {
      await new Promise((r) => setTimeout(r, 30));
      return getPull();
    };
    const results = await Promise.all([
      handleWebhook(delivery("burst-1", "pull_request", { ...prOpened, action: "synchronize" }), deps),
      handleWebhook(delivery("burst-2", "check_run", ciCompleted(A)), deps),
      handleWebhook(delivery("burst-3", "check_run", ciCompleted(A)), deps),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(store.jobs).toHaveLength(1);
    expect(store.jobs[0].status).toBe("done");
    expect(["burst-1", "burst-2", "burst-3"].map((d) => store.deliveries.get(d)?.status)).toEqual(["processed", "processed", "processed"]);
    expect(logs.some((l) => Array.isArray(l.coveredByConcurrentRun))).toBe(true);
    expect(gh.gate()?.conclusion).toBe("success");
  });

  it("test_ac_009: an event during a live lease never lets a second worker in; the PR is reconciled again after (Codex P1)", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    const pr = { githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 };
    const id = await store.enqueueReconcile(pr);

    // Worker A is inside reconcile: it read GitHub (CI still pending), and is held there.
    gh.runs = [];
    gh.addCi(A, null, "in_progress");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const real = jobRunner(deps);
    const workerA = runReconcileJobs(store, { run: async (job, ctx) => { await real.run(job, ctx); entered(); await held; } });
    await inside;

    // CI completes and its delivery enqueues the same PR while A holds the lease.
    gh.runs = gh.runs.filter((r) => r.name !== "verify");
    gh.addCi(A, "success");
    expect(await store.enqueueReconcile(pr)).toBe(id);

    // Worker B can't claim the live job, now or through the drain.
    expect(await store.takeDue(new Date(), new Date(Date.now() + LEASE_MS), 10, [id])).toEqual([]);
    const b = await runReconcileJobs(store, jobRunner(deps));
    expect(b).toEqual({ done: [], retried: [], dead: [], rerun: [], skipped: [] });

    // A finishes: its run may predate the event, so the job isn't done; it's due again.
    release();
    expect((await workerA).rerun).toEqual([id]);
    expect(store.jobs[0]).toMatchObject({ status: "pending", leaseToken: null });
    expect(await store.jobStatus(id)).toBe("pending");

    // The next run covers the event and publishes the current verdict.
    expect((await runReconcileJobs(store, jobRunner(deps))).done).toEqual([id]);
    expect(gh.gate()?.conclusion).toBe("success");
  });

  it("a delivery whose job another worker holds counts only after a run that started after it", async () => {
    const { store, gh, deps, logs } = setup();
    gh.addCi(A, "success");
    const pr = { githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 };
    await store.enqueueReconcile(pr);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const workerA = runReconcileJobs(store, { run: async () => { entered(); await held; } });
    await inside;

    const runs: number[] = [];
    const getPull = gh.getPull.bind(gh);
    gh.getPull = async () => {
      runs.push(Date.now());
      return getPull();
    };
    const response = handleWebhook(delivery("held-1", "check_run", ciCompleted(A)), deps);
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toEqual([]); // the webhook waits; it doesn't run the job beside A
    release();
    await workerA;
    expect((await response).status).toBe(200);
    expect(runs.length).toBeGreaterThan(0); // after A, the delivery's own pass ran the job again
    expect(store.jobs[0].status).toBe("done");
    expect(logs.some((l) => Array.isArray(l.coveredByConcurrentRun))).toBe(false);
  });

  it("the webhook budget counts from the request's arrival", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    let clock = 1_000_000;
    deps.now = () => new Date(clock);
    // Finding the PRs eats the whole budget, so the job isn't started and the delivery fails (and can be redelivered).
    const enqueue = store.enqueueReconcile.bind(store);
    store.enqueueReconcile = async (pr) => {
      clock += 9_000;
      return enqueue(pr);
    };
    const res = await handleWebhook(delivery("slow-1", "pull_request", prOpened), deps);
    expect(res.status).toBe(500);
    expect(gh.published).toEqual([]);
    expect(store.jobs[0].status).toBe("pending");
  });

  it("a stalled GitHub call can't hold the webhook past its budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { store, gh, deps } = setup();
      gh.addCi(A, "success");
      let signalSeen: AbortSignal | undefined;
      deps.github = async () => ({
        getPull: (_n: number, signal?: AbortSignal) => {
          signalSeen = signal;
          return new Promise<never>(() => {}); // GitHub never answers
        },
        listCheckRuns: (sha: string) => gh.listCheckRuns(sha),
        openPullsForCommit: (sha: string) => gh.openPullsForCommit(sha),
        publish: (sha: string, v: SpikeVerdict) => gh.publish(sha, v),
      });
      const pending = handleWebhook(delivery("stall-1", "pull_request", prOpened), deps);
      await vi.advanceTimersByTimeAsync(WEBHOOK_BUDGET_MS);
      const res = await pending;
      expect(res.status).toBe(500);
      expect(signalSeen?.aborted).toBe(true); // the GitHub call was cancelled, not left running
      expect(store.jobs[0]).toMatchObject({ status: "pending", leaseToken: null });
      expect(gh.published).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("the whole request answers within its 8 s budget (Codex P1 on #10)", () => {
    const emptyCheckRun = {
      action: "completed",
      installation: { id: INSTALL },
      repository: repo,
      check_run: { name: "verify", head_sha: A, app: { id: CI }, pull_requests: [] },
    };
    /** Never settles on its own; rejects once `signal` aborts, as a real fetch does. */
    const hangUntilAborted = <T,>(signal?: AbortSignal) =>
      new Promise<T>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

    async function answerTime(deps: WebhookDeps, req: Request) {
      const start = Date.now();
      let answeredAt: number | null = null;
      const pending = handleWebhook(req, deps).then((r) => ((answeredAt = Date.now()), r));
      await vi.advanceTimersByTimeAsync(WEBHOOK_BUDGET_MS);
      expect(answeredAt).not.toBeNull(); // answered by the 8 s mark, not when the hang ends
      return { res: await pending, ms: answeredAt! - start };
    }

    it("a commit-to-PR lookup that hangs is cancelled, and the delivery fails so GitHub can redeliver", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const { store, gh, deps } = setup();
        let lookupSignal: AbortSignal | undefined;
        deps.github = async () => ({
          getPull: () => gh.getPull(),
          listCheckRuns: (sha: string) => gh.listCheckRuns(sha),
          publish: (sha: string, v: SpikeVerdict) => gh.publish(sha, v),
          openPullsForCommit: (_sha: string, signal?: AbortSignal) => {
            lookupSignal = signal;
            return hangUntilAborted<number[]>(signal);
          },
        });
        const { res, ms } = await answerTime(deps, delivery("lookup-1", "check_run", emptyCheckRun));
        expect(res.status).toBe(500);
        expect(ms).toBeLessThanOrEqual(WEBHOOK_BUDGET_MS);
        expect(lookupSignal?.aborted).toBe(true);
        expect(store.deliveries.get("lookup-1")).toMatchObject({ status: "failed" });
        expect(gh.published).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("an installation-token fetch that hangs during PR discovery gets the request's signal and is cancelled", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const { store, deps } = setup();
        let tokenSignal: AbortSignal | undefined;
        deps.github = (_i, _o, _r, signal) => {
          tokenSignal = signal;
          return hangUntilAborted<RepoGitHub>(signal);
        };
        const { res } = await answerTime(deps, delivery("token-1", "check_run", emptyCheckRun));
        expect(res.status).toBe(500);
        expect(tokenSignal?.aborted).toBe(true);
        expect(store.deliveries.get("token-1")).toMatchObject({ status: "failed" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a ledger call that hangs doesn't hold the answer either", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const { store, deps } = setup();
        store.claimDelivery = () => new Promise(() => {}); // the database never answers
        const { res } = await answerTime(deps, delivery("ledger-1", "pull_request", prOpened));
        expect(res.status).toBe(500);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("a closed PR's job finishes without publishing", async () => {
    const { store, gh, deps } = setup();
    gh.pull.state = "closed";
    expect((await handleWebhook(delivery("d-10", "pull_request", prOpened), deps)).status).toBe(200);
    expect(store.jobs[0].status).toBe("done");
    expect(gh.published).toEqual([]);
  });
});

describe("runReconcileJobs (T-006)", () => {
  it("test_ac_005: failed runs back off 5, 10, 20, 40 s and the job is dead after the 5th failure", async () => {
    const { store } = setup();
    await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 });
    const runner = { run: vi.fn(async () => Promise.reject(new Error("GitHub 503"))) };
    let clock = 1_000_000;
    const now = () => new Date(clock);
    const delays: number[] = [];
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        // One millisecond early: not due, not taken.
        const early = await runReconcileJobs(store, runner, { now: () => new Date(store.jobs[0].nextAttemptAt.getTime() - 1) });
        expect(early.retried).toEqual([]);
        clock = store.jobs[0].nextAttemptAt.getTime();
      }
      const r = await runReconcileJobs(store, runner, { now });
      if (attempt < MAX_ATTEMPTS) {
        expect(r.retried).toEqual([1]);
        delays.push(store.jobs[0].nextAttemptAt.getTime() - clock);
      } else {
        expect(r.dead).toEqual([1]);
      }
    }
    expect(delays).toEqual([backoffMs(1), backoffMs(2), backoffMs(3), backoffMs(4)]);
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(store.jobs[0]).toMatchObject({ status: "dead", attempts: 5 });
    expect(store.jobs[0].lastError).toMatch(/503/);
    expect(runner.run).toHaveBeenCalledTimes(5);
  });

  it("a runner whose lease expired can't record its outcome over the new holder's", async () => {
    const { store } = setup();
    await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 });
    const t0 = new Date(5_000_000);
    const [first] = await store.takeDue(t0, new Date(t0.getTime() + LEASE_MS), 10);
    const t1 = new Date(t0.getTime() + LEASE_MS); // the first lease ran out
    const [second] = await store.takeDue(t1, new Date(t1.getTime() + LEASE_MS), 10);
    expect(second.id).toBe(first.id);
    expect(await store.finishJob(first, 1, { retryAt: new Date(0), error: "late" })).toBe("lost");
    expect(await store.finishJob(second, 1, "done")).toBe("done");
    expect(store.jobs[0]).toMatchObject({ status: "done", attempts: 1 });
  });

  it("stops taking jobs once the time budget is spent; skipped jobs stay pending", async () => {
    const { store } = setup();
    for (let n = 1; n <= 3; n++) await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: n });
    let clock = 9_000_000;
    const runner = { run: vi.fn(async () => void (clock += 4_000)) };
    const r = await runReconcileJobs(store, runner, { now: () => new Date(clock), budgetMs: 6_000 });
    expect(r.done).toEqual([1, 2]);
    expect(r.skipped).toEqual([3]);
    expect(store.jobs[2].status).toBe("pending");
  });

  it("test_ac_010: a stalled worker past its deadline never publishes, even after its lease went to a replacement (Codex P1 on #10)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { store, gh, deps } = setup();
      gh.addCi(A, "success");
      const id = await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 });

      // Worker A stalls inside GitHub's GET /pulls and ignores its abort signal; its stale view of CI is "in progress".
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let attemptedPublish = false;
      const staleView: RepoGitHub = {
        getPull: async () => {
          await held;
          return { ...gh.pull };
        },
        listCheckRuns: async (sha) => ({
          runs: [{ id: 999, name: "verify", headSha: sha, status: "in_progress", conclusion: null, producerAppId: CI }],
          complete: true,
          totalCount: 1,
        }),
        openPullsForCommit: async () => [1],
        publish: async (sha, verdict) => {
          attemptedPublish = true;
          await gh.publish(sha, verdict);
        },
      };
      const workerA = runReconcileJobs(store, jobRunner({ ...deps, github: async () => staleView }));

      // A's deadline passes: the run stops waiting for it and records a retry while it still holds the lease.
      await vi.advanceTimersByTimeAsync(DEFAULT_BUDGET_MS);
      const a = await workerA;
      expect(a.retried).toEqual([id]);
      expect(store.jobs[0].lastError).toMatch(/did not finish within/);

      // Well past A's lease, worker B takes the job and publishes the current verdict.
      await vi.advanceTimersByTimeAsync(LEASE_MS);
      expect((await runReconcileJobs(store, jobRunner(deps))).done).toEqual([id]);
      expect(gh.published).toEqual([{ sha: A, verdict: "pass" }]);

      // A wakes up with its stale view. Without the guard it would publish "pending" over B's verdict.
      release();
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect(attemptedPublish).toBe(false);
      expect(gh.published).toEqual([{ sha: A, verdict: "pass" }]);
      expect(gh.gate()?.conclusion).toBe("success");
      expect(store.jobs[0].status).toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a run whose deadline passed while it read GitHub may not publish", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 });
    let clock = 2_000_000;
    // Reading GitHub takes until 1 s short of the lease, far past the run's deadline.
    const slow: RepoGitHub = {
      getPull: async () => {
        clock += LEASE_MS - 1_000;
        return gh.getPull();
      },
      listCheckRuns: (sha) => gh.listCheckRuns(sha),
      openPullsForCommit: (sha) => gh.openPullsForCommit(sha),
      publish: (sha, verdict) => gh.publish(sha, verdict),
    };
    const r = await runReconcileJobs(store, jobRunner({ ...deps, github: async () => slow }), { now: () => new Date(clock), budgetMs: LEASE_MS });
    expect(r.retried).toHaveLength(1);
    expect(gh.published).toEqual([]);
    expect(store.jobs[0].lastError).toMatch(/may not publish/);
  });

  it("runs another repo's job through that repo's own client", async () => {
    const { store, deps } = setup();
    const repos: Record<string, FakeRepo> = { demo: new FakeRepo(), other: new FakeRepo() };
    repos.other.pull.baseRepoId = 100; // a different repository has its own GitHub id
    repos.demo.addCi(A, "success");
    repos.other.addCi(A, "failure");
    deps.github = async (_installation, _owner, name) => repos[name];
    await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "other", prNumber: 1 });
    await store.enqueueReconcile({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1 });
    await runReconcileJobs(store, jobRunner(deps));
    expect(repos.other.published).toEqual([{ sha: A, verdict: "fail" }]);
    expect(repos.demo.published).toEqual([{ sha: A, verdict: "pass" }]);
  });
});

describe("drain endpoint auth (T-006)", () => {
  const good = "x".repeat(32);
  it("test_ac_007: drainAuth refuses a missing, short or wrong secret; accepts the right one", () => {
    expect(drainAuth(undefined, good)).toEqual({ ok: false, status: 503 });
    expect(drainAuth("short-secret", "short-secret")).toEqual({ ok: false, status: 503 });
    expect(drainAuth(good, null)).toEqual({ ok: false, status: 401 });
    expect(drainAuth(good, "y".repeat(32))).toEqual({ ok: false, status: 401 });
    expect(drainAuth(good, good.slice(1))).toEqual({ ok: false, status: 401 });
    expect(drainAuth(good, good)).toEqual({ ok: true });
  });

  it("test_ac_007: the route refuses before building any dependency or touching the ledger", async () => {
    vi.resetModules();
    const webhookDeps = vi.fn(() => {
      throw new Error("must not be called");
    });
    vi.doMock("../server/deps", () => ({ webhookDeps }));
    const { POST } = await import("../../app/api/internal/jobs/drain/route");
    const call = (secret?: string) =>
      POST(new Request("http://localhost/api/internal/jobs/drain", { method: "POST", headers: secret ? { "x-limpid-drain-secret": secret } : {} }));

    vi.stubEnv("LIMPID_DRAIN_SECRET", good);
    expect((await call()).status).toBe(401);
    expect((await call("y".repeat(32))).status).toBe(401);
    vi.stubEnv("LIMPID_DRAIN_SECRET", "too-short");
    expect((await call("too-short")).status).toBe(503);
    expect(webhookDeps).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    vi.doUnmock("../server/deps");
  });
});
