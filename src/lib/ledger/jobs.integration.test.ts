/**
 * T-006 on the LOCAL Amplify stack: the Postgres ledger store behind the real
 * webhook handler (GitHub faked), its atomic SQL helpers, and access rules for
 * the server-only tables and functions.
 *
 *   LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:<port> npx vitest run src/lib/ledger
 */
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";
import { LEASE_MS, runReconcileJobs } from "../gate/jobs";
import { GATE_CHECK_NAME } from "../gate/reconcile";
import { parseTrustedChecks, type ObservedCheckRun, type SpikeVerdict } from "../gate/spike";
import { handleWebhook, jobRunner, type RepoGitHub, type WebhookDeps } from "../github/webhook-handler";
import { PostgresLedgerStore } from "./store";

const RUN = process.env.LIMPID_DB_TESTS === "1";
const URL_ = process.env.LIMPID_BACKEND_URL ?? "";
const SECRET = "t006-local-secret";
const sha = () => randomBytes(20).toString("hex");
const uniquePr = () => ({ githubInstallationId: randomInt(1, 2 ** 40), owner: "acme", repo: "demo", prNumber: 1 });

class FakeRepo implements RepoGitHub {
  runs: ObservedCheckRun[] = [];
  published: SpikeVerdict["kind"][] = [];
  calls = 0;
  failPublishes = 0;
  constructor(public headSha: string) {
    this.runs.push({ id: 1, name: "verify", headSha, status: "completed", conclusion: "success", producerAppId: 15368 });
  }
  async getPull() {
    this.calls++;
    return { number: 1, state: "open" as const, headSha: this.headSha, isFork: false, baseSha: "b".repeat(40), baseRepoId: 99 };
  }
  async listCheckRuns(s: string) {
    this.calls++;
    const runs = this.runs.filter((r) => r.headSha === s);
    return { runs, complete: true, totalCount: runs.length };
  }
  async openPullsForCommit() {
    return [1];
  }
  async publish(s: string, verdict: SpikeVerdict) {
    this.calls++;
    if (this.failPublishes-- > 0) throw new Error("GitHub POST /check-runs failed: 503");
    this.published.push(verdict.kind);
    this.runs.push({ id: this.runs.length + 1, name: GATE_CHECK_NAME, headSha: s, status: "completed", conclusion: verdict.kind === "pass" ? "success" : "failure", producerAppId: 777 });
  }
}

function signed(id: string, payload: object) {
  const body = JSON.stringify(payload);
  return new Request("http://localhost/api/github/webhook", {
    method: "POST",
    headers: { "x-github-event": "pull_request", "x-github-delivery": id, "x-hub-signature-256": "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex") },
    body,
  });
}

describe.skipIf(!RUN)("T-006 ledger store and reconcile jobs (local stack)", () => {
  let svc: ReturnType<typeof createClient>;
  let store: PostgresLedgerStore;
  let user: ReturnType<typeof createClient>;
  let anon: ReturnType<typeof createClient>;
  let userId = "";
  const admin = () => createServerAdmin({ baseUrl: `${URL_}/auth` });

  beforeAll(async () => {
    if (!["127.0.0.1", "localhost", "::1"].includes(new URL(URL_).hostname)) throw new Error(`Refusing non-local backend ${URL_}`);
    svc = createClient(URL_, { awsCredentialsProvider: async () => ({ accessKeyId: "local", secretAccessKey: "local" }) });
    store = new PostgresLedgerStore(svc);
    const email = `t006-${randomBytes(4).toString("hex")}@example.test`;
    const password = randomBytes(18).toString("base64url");
    const created = await admin().createUser({ email, password, name: "T-006" });
    expect(created.error).toBeNull();
    userId = (created.data as { user: { id: string } }).user.id;
    user = createClient(URL_, "hpk_v1.local", { auth: { authMode: "token", sessionStore: "memory" } });
    expect((await user.auth.signIn.email({ email, password })).error).toBeNull();
    anon = createClient(URL_, "hpk_v1.local", { auth: { authMode: "token", sessionStore: "memory" } });
  }, 60_000);

  afterAll(async () => {
    if (userId) await admin().deleteUser({ userId });
  });

  it("test_ac_006: users and anon can't read or write reconcile_jobs or webhook_deliveries, or call the helpers", async () => {
    for (const c of [user, anon]) {
      for (const table of ["reconcile_jobs", "webhook_deliveries"]) {
        const read = await c.from(table).select("*").limit(1);
        expect(`${read.error?.code} ${read.error?.message}`).toMatch(/^42501 permission denied/);
      }
      expect((await c.from("reconcile_jobs").insert({ github_installation_id: 1, owner: "a", repo: "b", pr_number: 1 })).error?.code).toBe("42501");
      expect((await c.from("webhook_deliveries").insert({ delivery_id: `forged-${randomBytes(4).toString("hex")}`, event: "x" })).error?.code).toBe("42501");
      const claim = await c.rpc("limpid_claim_delivery", { p_delivery_id: `forged-${randomBytes(4).toString("hex")}`, p_event: "x" });
      expect(claim.error?.code).toBe("42501");
      const enqueue = await c.rpc("limpid_enqueue_reconcile", { p_installation: 1, p_owner: "a", p_repo: "b", p_pr: 1 });
      expect(enqueue.error?.code).toBe("42501");
      const take = await c.rpc("limpid_take_jobs", { p_now: new Date().toISOString(), p_lease_until: new Date().toISOString(), p_limit: 1 });
      expect(take.error?.code).toBe("42501");
      const finish = await c.rpc("limpid_finish_job", { p_id: 1, p_token: "00000000-0000-0000-0000-000000000000", p_attempts: 1, p_outcome: "done" });
      expect(finish.error?.code).toBe("42501");
    }
  });

  it("test_ac_008: the real handler on the Postgres store processes a delivery once and finishes its job", async () => {
    const head = sha();
    const gh = new FakeRepo(head);
    const deps: WebhookDeps = { secret: SECRET, trusted: parseTrustedChecks("15368:verify"), ourAppId: 777, store, github: async () => gh, log: () => {} };
    const id = `t006-${randomBytes(8).toString("hex")}`;
    const installation = randomInt(1, 2 ** 40);
    const payload = { action: "opened", installation: { id: installation }, repository: { name: "demo", owner: { login: "acme" } }, pull_request: { number: 1 } };

    expect((await handleWebhook(signed(id, payload), deps)).status).toBe(200);
    const calls = gh.calls;
    expect(await (await handleWebhook(signed(id, payload), deps)).json()).toEqual({ ok: true, duplicate: true });
    expect(gh.calls).toBe(calls);
    expect(gh.published).toEqual(["pass"]);

    const d = await svc.from("webhook_deliveries").select("status, attempts, processed_at").eq("delivery_id", id).single();
    expect(d.data).toMatchObject({ status: "processed", attempts: 1 });
    expect(d.data?.processed_at).not.toBeNull();
    const jobs = await svc.from("reconcile_jobs").select("status, attempts").eq("github_installation_id", installation);
    expect(jobs.data).toEqual([{ status: "done", attempts: 1 }]);
  });

  it("claims are atomic: five concurrent claims of one delivery get distinct attempt numbers", async () => {
    const id = `t006-${randomBytes(8).toString("hex")}`;
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimDelivery(id, "pull_request")));
    expect(claims.filter((c) => c.kind === "new")).toHaveLength(1);
    expect(claims.map((c) => c.attempts).sort()).toEqual([1, 2, 3, 4, 5]);
    await store.finishDelivery(id, { ok: true });
    await store.finishDelivery(id, { ok: false, error: "a racing failure" });
    expect(await store.claimDelivery(id, "pull_request")).toEqual({ kind: "duplicate", attempts: 5 });
  });

  it("one pending job per PR; a failed run backs off; an expired lease can't record its outcome", async () => {
    const pr = uniquePr();
    const first = await store.enqueueReconcile(pr);
    expect(await store.enqueueReconcile(pr)).toBe(first);

    const head = sha();
    const gh = new FakeRepo(head);
    gh.failPublishes = 1;
    const runner = jobRunner({ store, github: async () => gh, trusted: parseTrustedChecks("15368:verify"), ourAppId: 777 });
    const r = await runReconcileJobs(store, runner, { ids: [first] });
    expect(r.retried).toEqual([first]);
    const row = await svc.from("reconcile_jobs").select("status, attempts, next_attempt_at, last_error").eq("id", first).single();
    expect(row.data).toMatchObject({ status: "pending", attempts: 1 });
    expect(Date.parse(row.data!.next_attempt_at as string)).toBeGreaterThan(Date.now());
    expect((await store.retryAt(pr))?.getTime()).toBe(Date.parse(row.data!.next_attempt_at as string));
    expect(await store.retryAt({ ...pr, prNumber: 2 })).toBeNull();
    expect(row.data?.last_error).toMatch(/503/);

    // Enqueueing again makes the backed-off job due now, and it then succeeds.
    expect(await store.enqueueReconcile(pr)).toBe(first);
    expect((await runReconcileJobs(store, runner, { ids: [first] })).done).toEqual([first]);
    expect(gh.published).toEqual(["pass"]);

    // An expired lease: the second holder records, the first can't.
    const jobId = await store.enqueueReconcile(uniquePr());
    const t0 = new Date(Date.now() + 1_000);
    const [held] = await store.takeDue(t0, new Date(t0.getTime() + LEASE_MS), 5, [jobId]);
    const t1 = new Date(t0.getTime() + LEASE_MS);
    const [stolen] = await store.takeDue(t1, new Date(t1.getTime() + LEASE_MS), 5, [jobId]);
    expect(stolen?.id).toBe(jobId);
    expect(await store.finishJob(held, 1, { retryAt: new Date(), error: "late" })).toBe("lost");
    expect(await store.finishJob(stolen, 1, "done")).toBe("done");
  });

  it("T-023 AC-007, AC-008: re-checks open PRs last checked before the cutoff, oldest first, and skips closed ones", async () => {
    // Times in 2001, so other tests' PRs are never due here.
    const make = async (finished: string) => {
      const pr = { ...uniquePr(), repo: `demo-${randomBytes(4).toString("hex")}`, githubRepoId: randomInt(1, 2 ** 40) };
      await store.syncRevision({ ...pr, accountLogin: "acme", fullName: `acme/${pr.repo}`, headSha: sha(), baseSha: sha(), policyVersion: `sha256:${randomBytes(32).toString("hex")}` });
      const id = await store.enqueueReconcile(pr);
      const [job] = await store.takeDue(new Date(Date.now() + 1_000), new Date(Date.now() + LEASE_MS), 1, [id]);
      expect(await store.finishJob(job, 1, "done")).toBe("done");
      expect((await svc.from("reconcile_jobs").update({ finished_at: finished }).eq("id", id)).error).toBeNull();
      return pr;
    };
    const pending = async (pr: { githubInstallationId: number }) =>
      (await svc.from("reconcile_jobs").select("id").eq("github_installation_id", pr.githubInstallationId).eq("status", "pending")).data!.length;
    const newer = await make("2001-01-02T00:00:00Z");
    const older = await make("2001-01-01T00:00:00Z");
    const closed = await make("2001-01-01T00:00:00Z");
    const recent = await make("2001-02-01T00:00:00Z");
    // A renamed repository whose old name was reused: closing one PR leaves the other open, and the name is queued once.
    const twin = { ...older, githubRepoId: randomInt(1, 2 ** 40) };
    await store.syncRevision({ ...twin, accountLogin: "acme", fullName: `acme/${older.repo}`, headSha: sha(), baseSha: sha(), policyVersion: `sha256:${randomBytes(32).toString("hex")}` });
    const close = (pr: { githubInstallationId: number; githubRepoId: number; prNumber: number }) => store.closePull(pr.githubInstallationId, pr.githubRepoId, pr.prNumber);
    await close(closed);
    const cutoff = new Date("2001-01-15T00:00:00Z");

    expect(await store.enqueueRechecks(cutoff, -1)).toBe(0);
    expect(await store.enqueueRechecks(cutoff, 1)).toBe(1);
    expect([await pending(older), await pending(newer)]).toEqual([1, 0]);
    expect(await store.enqueueRechecks(cutoff, 5)).toBe(1); // older is already queued
    expect([await pending(older), await pending(newer), await pending(closed), await pending(recent)]).toEqual([1, 1, 0, 0]);
    // Leave nothing due for later runs of this test.
    await close(twin);
    const open = await svc.from("pull_requests").select("state, repos!inner(github_repo_id)").eq("repos.github_repo_id", older.githubRepoId).single();
    expect(open.data).toMatchObject({ state: "open" });
    for (const pr of [newer, older, recent]) await close(pr);
    expect(await store.enqueueRechecks(cutoff, 5)).toBe(0);

    for (const [fn, args] of [
      ["limpid_enqueue_rechecks", { p_before: cutoff.toISOString(), p_limit: 1 }],
      ["limpid_close_pr", { p_installation: 1, p_github_repo: 1, p_pr: 1 }],
    ] as const) {
      expect((await anon.rpc(fn, args)).error?.code).toBe("42501");
      expect((await user.rpc(fn, args)).error?.code).toBe("42501");
    }
  });

  it("an enqueue during a live lease keeps the lease; the holder's finish turns into a rerun (Codex P1)", async () => {
    const pr = uniquePr();
    const jobId = await store.enqueueReconcile(pr);
    const t0 = new Date(Date.now() + 1_000);
    const [a] = await store.takeDue(t0, new Date(t0.getTime() + LEASE_MS), 5, [jobId]);
    expect(a?.id).toBe(jobId);
    expect(await store.enqueueReconcile(pr)).toBe(jobId);
    expect(await store.takeDue(new Date(t0.getTime() + 1), new Date(t0.getTime() + LEASE_MS), 5, [jobId])).toEqual([]);
    expect(await store.finishJob(a, 1, "done")).toBe("rerun");
    expect(await store.jobStatus(jobId)).toBe("pending");
    const [b] = await store.takeDue(new Date(Date.now() + 1_000), new Date(Date.now() + LEASE_MS), 5, [jobId]);
    expect(b?.id).toBe(jobId);
    expect(await store.finishJob(a, 1, "done")).toBe("lost");
    expect(await store.finishJob(b, 1, "done")).toBe("done");
  });

  it("a burst of three deliveries for one PR on Postgres: all 200, one job, done", async () => {
    const head = sha();
    const gh = new FakeRepo(head);
    const getPull = gh.getPull.bind(gh);
    gh.getPull = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return getPull();
    };
    const deps: WebhookDeps = { secret: SECRET, trusted: parseTrustedChecks("15368:verify"), ourAppId: 777, store, github: async () => gh, log: () => {} };
    const installation = randomInt(1, 2 ** 40);
    const payload = { action: "synchronize", installation: { id: installation }, repository: { name: "demo", owner: { login: "acme" } }, pull_request: { number: 1 } };
    const ids = [1, 2, 3].map(() => `t006-burst-${randomBytes(6).toString("hex")}`);
    const res = await Promise.all(ids.map((id) => handleWebhook(signed(id, payload), deps)));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    const jobs = await svc.from("reconcile_jobs").select("status").eq("github_installation_id", installation);
    expect(jobs.data?.map((j) => j.status)).toContain("done");
    expect(jobs.data?.filter((j) => j.status === "pending")).toEqual([]);
    const d = await svc.from("webhook_deliveries").select("status").in("delivery_id", ids);
    expect(d.data?.map((x) => x.status)).toEqual(["processed", "processed", "processed"]);
  });

  it("two runners racing for the same due job: only one leases it", async () => {
    const jobId = await store.enqueueReconcile(uniquePr());
    const now = new Date(Date.now() + 1_000);
    const lease = new Date(now.getTime() + LEASE_MS);
    const [a, b] = await Promise.all([store.takeDue(now, lease, 50, [jobId]), store.takeDue(now, lease, 50, [jobId])]);
    expect([a, b].filter((rows) => rows.some((r) => r.id === jobId))).toHaveLength(1);
  });
});
