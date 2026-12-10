import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryLedgerStore, type Verdict } from "../ledger/store";
import { drainOutbox, MAX_ATTEMPTS, backoffMs } from "../gate/outbox";
import { GATE_CHECK_NAME, type PullSnapshot } from "../gate/reconcile";
import { parseTrustedChecks, type ObservedCheckRun } from "../gate/spike";
import { drainAuth } from "../server/drain-auth";
import { handleWebhook, outboxSender, type RepoGitHub, type WebhookDeps } from "./webhook-handler";

const SECRET = "test-webhook-secret";
const OUR_APP = 777;
const CI = 15368;
const A = "a".repeat(40);
const B = "b".repeat(40);
const INSTALL = 42;

/** In-memory GitHub for one repo: one PR, check runs, publish calls (optionally failing). */
class FakeRepo implements RepoGitHub {
  nextId = 1;
  runs: ObservedCheckRun[] = [];
  pull: PullSnapshot = { number: 1, state: "open", headSha: A, isFork: false };
  published: { sha: string; verdict: Verdict }[] = [];
  failPublishes = 0;
  failGetPull = 0;
  calls = 0;

  addCi(sha: string, conclusion: string | null, status = "completed") {
    this.runs.push({ id: this.nextId++, name: "verify", headSha: sha, status, conclusion, producerAppId: CI });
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
  async publishCheck(sha: string, check: { verdict: Verdict }) {
    this.calls++;
    if (this.failPublishes > 0) {
      this.failPublishes--;
      throw new Error("GitHub POST /check-runs failed: 503");
    }
    this.published.push({ sha, verdict: check.verdict });
    this.runs.push({
      id: this.nextId++,
      name: GATE_CHECK_NAME,
      headSha: sha,
      status: check.verdict === "pending" ? "in_progress" : "completed",
      conclusion: check.verdict === "pending" ? null : check.verdict === "pass" ? "success" : "failure",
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

const prOpened = { action: "opened", installation: { id: INSTALL }, repository: { name: "demo", owner: { login: "acme" } }, pull_request: { number: 1 } };

describe("handleWebhook (T-006)", () => {
  it("test_ac_001: the same delivery twice is processed once (adversarial test 11)", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");

    const first = await handleWebhook(delivery("d-1", "pull_request", prOpened), deps);
    expect(first.status).toBe(200);
    const callsAfterFirst = gh.calls;
    expect(gh.published).toEqual([{ sha: A, verdict: "pass" }]);

    const second = await handleWebhook(delivery("d-1", "pull_request", prOpened), deps);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, duplicate: true });
    expect(gh.calls).toBe(callsAfterFirst);
    expect(store.outbox).toHaveLength(1);
    expect(store.deliveries.get("d-1")).toMatchObject({ status: "processed", attempts: 1 });
  });

  it("test_ac_002: a failed delivery is recorded, then processed when GitHub redelivers it", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    gh.failGetPull = 1;

    const failed = await handleWebhook(delivery("d-2", "pull_request", prOpened), deps);
    expect(failed.status).toBe(500);
    expect(store.deliveries.get("d-2")).toMatchObject({ status: "failed", attempts: 1 });
    expect(store.deliveries.get("d-2")?.lastError).toMatch(/502/);

    const redelivered = await handleWebhook(delivery("d-2", "pull_request", prOpened), deps);
    expect(redelivered.status).toBe(200);
    expect(store.deliveries.get("d-2")).toMatchObject({ status: "processed", attempts: 2, lastError: null });
    expect(gh.published).toEqual([{ sha: A, verdict: "pass" }]);
  });

  it("test_ac_003: a verdict is queued in the outbox before it is sent", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    const order: string[] = [];
    const enqueue = store.enqueuePublish.bind(store);
    store.enqueuePublish = async (r) => {
      order.push(`enqueue:${r.verdict}`);
      return enqueue(r);
    };
    const publish = gh.publishCheck.bind(gh);
    gh.publishCheck = async (sha, check) => {
      order.push(`send:${check.verdict}`);
      return publish(sha, check);
    };

    await handleWebhook(delivery("d-3", "pull_request", prOpened), deps);
    expect(order).toEqual(["enqueue:pass", "send:pass"]);
    expect(store.outbox[0]).toMatchObject({ status: "sent", headSha: A, prNumber: 1, githubInstallationId: INSTALL, attempts: 1 });
  });

  it("a publish GitHub refuses is deferred to the outbox, and the delivery still counts as processed", async () => {
    const { store, gh, deps } = setup();
    gh.addCi(A, "success");
    gh.failPublishes = 1;

    const res = await handleWebhook(delivery("d-4", "pull_request", prOpened), deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { deferred?: boolean; published: number }[] };
    expect(body.results[0]).toMatchObject({ deferred: true, published: 1 });
    expect(store.outbox).toHaveLength(1);
    expect(store.outbox[0]).toMatchObject({ status: "pending", attempts: 1 });
    expect(store.deliveries.get("d-4")?.status).toBe("processed");
  });

  it("drains another repo's queued row through that repo's own client, not this request's", async () => {
    const { store, deps } = setup();
    const C = "c".repeat(40);
    const repos: Record<string, FakeRepo> = { demo: new FakeRepo(), other: new FakeRepo() };
    repos.demo.addCi(A, "success");
    repos.other.pull.headSha = C;
    deps.github = async (_installation, _owner, repo) => repos[repo];
    await store.enqueuePublish({ githubInstallationId: 99, owner: "acme", repo: "other", prNumber: 1, headSha: C, verdict: "fail", title: "t", summary: "s" });

    await handleWebhook(delivery("d-7", "pull_request", prOpened), deps);
    expect(repos.other.published).toEqual([{ sha: C, verdict: "fail" }]);
    expect(repos.demo.published).toEqual([{ sha: A, verdict: "pass" }]);
    expect(store.outbox.map((r) => r.status)).toEqual(["sent", "sent"]);
  });

  it("rejects a bad signature before touching the ledger, and a missing delivery id", async () => {
    const { store, deps } = setup();
    expect((await handleWebhook(delivery("d-5", "pull_request", prOpened, "wrong-secret"), deps)).status).toBe(401);
    const noId = delivery("x", "pull_request", prOpened);
    noId.headers.delete("x-github-delivery");
    expect((await handleWebhook(noId, deps)).status).toBe(400);
    expect(store.deliveries.size).toBe(0);
  });

  it("records ignored events as processed, so a redelivery is a cheap duplicate", async () => {
    const { store, gh, deps } = setup();
    const closed = { ...prOpened, action: "closed" };
    expect(await (await handleWebhook(delivery("d-6", "pull_request", closed), deps)).json()).toMatchObject({ ignored: "closed" });
    expect(store.deliveries.get("d-6")?.status).toBe("processed");
    expect(await (await handleWebhook(delivery("d-6", "pull_request", closed), deps)).json()).toEqual({ ok: true, duplicate: true });
    expect(gh.calls).toBe(0);
  });
});

describe("drainOutbox (T-006)", () => {
  it("test_ac_004: a row for an older head is superseded and never sent", async () => {
    const { store, gh, deps } = setup();
    await store.enqueuePublish({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1, headSha: A, verdict: "pass", title: "t", summary: "s" });
    gh.pull.headSha = B; // the agent pushed again
    const result = await drainOutbox(store, outboxSender(deps));
    expect(result.superseded).toEqual([1]);
    expect(gh.published).toEqual([]);
    expect(store.outbox[0].status).toBe("superseded");
  });

  it("test_ac_005: failed sends back off 5, 10, 20, 40 s and the row is dead after the 5th failure", async () => {
    const { store, gh, deps } = setup();
    gh.failPublishes = 100;
    await store.enqueuePublish({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1, headSha: A, verdict: "fail", title: "t", summary: "s" });
    let clock = 1_000_000;
    const now = () => new Date(clock);
    const delays: number[] = [];
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // Not due yet: nothing is taken.
      if (attempt > 1) expect((await drainOutbox(store, outboxSender(deps), { now: () => new Date(store.outbox[0].nextAttemptAt.getTime() - 1) })).retried).toEqual([]);
      if (attempt > 1) clock = store.outbox[0].nextAttemptAt.getTime();
      const r = await drainOutbox(store, outboxSender(deps), { now });
      if (attempt < MAX_ATTEMPTS) {
        expect(r.retried).toEqual([1]);
        delays.push(store.outbox[0].nextAttemptAt.getTime() - clock);
      } else {
        expect(r.dead).toEqual([1]);
      }
    }
    expect(delays).toEqual([backoffMs(1), backoffMs(2), backoffMs(3), backoffMs(4)]);
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(store.outbox[0]).toMatchObject({ status: "dead", attempts: 5 });
    expect(store.outbox[0].lastError).toMatch(/503/);
  });

  it("leases rows, so a second drain at the same moment doesn't send them again", async () => {
    const { store, gh } = setup();
    await store.enqueuePublish({ githubInstallationId: INSTALL, owner: "acme", repo: "demo", prNumber: 1, headSha: A, verdict: "pass", title: "t", summary: "s" });
    const t = new Date(5_000_000);
    const taken = await store.takeDue(t, new Date(t.getTime() + 60_000), 10);
    expect(taken).toHaveLength(1);
    expect(await store.takeDue(t, new Date(t.getTime() + 60_000), 10)).toEqual([]);
    expect(gh.published).toEqual([]);
  });
});

describe("drainAuth (T-006)", () => {
  const good = "x".repeat(32);
  it("test_ac_007: refuses a missing, short or wrong secret; accepts the right one", () => {
    expect(drainAuth(undefined, good)).toEqual({ ok: false, status: 503 });
    expect(drainAuth("short-secret", "short-secret")).toEqual({ ok: false, status: 503 });
    expect(drainAuth(good, null)).toEqual({ ok: false, status: 401 });
    expect(drainAuth(good, "y".repeat(32))).toEqual({ ok: false, status: 401 });
    expect(drainAuth(good, good.slice(1))).toEqual({ ok: false, status: 401 });
    expect(drainAuth(good, good)).toEqual({ ok: true });
  });
});
