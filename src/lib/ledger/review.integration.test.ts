/**
 * T-008b on the LOCAL Amplify stack: the review queue and the daily review
 * budget in Postgres.
 *
 *   LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:<port> npx vitest run src/lib/ledger
 */
import { randomBytes, randomInt } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { INVALID_REPLY, PostgresLedgerStore } from "./store";

const RUN = process.env.LIMPID_DB_TESTS === "1";
const URL_ = process.env.LIMPID_BACKEND_URL ?? "";
const sha = () => randomBytes(20).toString("hex");

describe.skipIf(!RUN)("T-008b review queue and budget (local stack)", () => {
  let svc: ReturnType<typeof createClient>;
  let store: PostgresLedgerStore;
  let anon: ReturnType<typeof createClient>;

  beforeAll(() => {
    if (!["127.0.0.1", "localhost", "::1"].includes(new URL(URL_).hostname)) throw new Error(`Refusing non-local backend ${URL_}`);
    svc = createClient(URL_, { awsCredentialsProvider: async () => ({ accessKeyId: "local", secretAccessKey: "local" }) });
    store = new PostgresLedgerStore(svc);
    anon = createClient(URL_, "hpk_v1.local", { auth: { authMode: "token", sessionStore: "memory" } });
  });

  async function revision() {
    const head = sha();
    const base = sha();
    const r = await store.syncRevision({
      githubInstallationId: randomInt(1, 2 ** 40),
      accountLogin: "acme",
      githubRepoId: randomInt(1, 2 ** 40),
      fullName: "acme/demo",
      prNumber: 7,
      headSha: head,
      baseSha: base,
      policyVersion: `sha256:${randomBytes(32).toString("hex")}`,
    });
    return { ...r, head, base };
  }

  it("test_ac_111: anon can't read the review tables or call the review helpers", async () => {
    for (const table of ["review_jobs", "review_spend"]) {
      expect((await anon.from(table).select("*").limit(1)).error?.code).toBe("42501");
    }
    const calls: [string, Record<string, unknown>][] = [
      ["limpid_enqueue_review", { p_revision: 1 }],
      ["limpid_take_review_jobs", { p_now: new Date().toISOString(), p_lease_until: new Date().toISOString(), p_limit: 1 }],
      ["limpid_finish_review_job", { p_id: 1, p_token: "00000000-0000-0000-0000-000000000000", p_attempts: 1, p_outcome: "done" }],
      ["limpid_reserve_review_budget", { p_installation: 1, p_day: "2026-12-14", p_amount: 0, p_cap: 1 }],
      ["limpid_settle_review_spend", { p_installation: 1, p_day: "2026-12-14", p_reserved: 0, p_actual: 0 }],
    ];
    for (const [fn, args] of calls) expect(`${fn}: ${(await anon.rpc(fn, args)).error?.code}`).toBe(`${fn}: 42501`);
  });

  it("test_ac_272: an invalid reply is told apart from a reviewer that never answered", async () => {
    const r = await revision();
    for (const [source, title] of [["nvidia", "Review error"], ["qwen", "Review error"]]) {
      const { evidenceId } = await store.startAttempt(r.revisionId, "model_review", source, `test/${source}`);
      await store.finishAttempt(evidenceId, { status: "error", blockingCount: 1, findings: [{ severity: "high", file: null, line: null, title, detail: "d", blocking: true, ...(source === "qwen" ? INVALID_REPLY : {}) }] });
    }
    expect(await store.invalidReviews(r.revisionId)).toEqual([{ source: "qwen", attemptNum: 1 }]);
  });

  it("test_ac_112: one review job per revision; a lease keeps it with one runner, and only the holder records", async () => {
    const r = await revision();
    const id = await store.enqueueReview(r.revisionId);
    expect(await store.enqueueReview(r.revisionId)).toBe(id);

    // Take only this job: lease far in the past for other tests' jobs isn't our concern, so filter by id.
    const now = new Date(Date.now() + 60 * 60_000);
    const taken = (await store.takeReviewJobs(now, new Date(now.getTime() + 120_000), 1000)).filter((j) => j.id === id);
    expect(taken).toHaveLength(1);
    expect(taken[0]).toMatchObject({ revisionId: r.revisionId, prNumber: 7, owner: "acme", repo: "demo", headSha: r.head, baseSha: r.base });
    expect((await store.takeReviewJobs(now, new Date(now.getTime() + 120_000), 1000)).some((j) => j.id === id)).toBe(false);

    expect(await store.finishReviewJob({ ...taken[0], leaseToken: "00000000-0000-0000-0000-000000000000" }, 1, "done")).toBe("lost");
    expect(await store.finishReviewJob(taken[0], 1, "done")).toBe("done");
    const row = await svc.from("review_jobs").select("status, attempts").eq("id", id).single();
    expect(row.data).toMatchObject({ status: "done", attempts: 1 });
  });

  it("test_ac_113: concurrent reservations never exceed the daily cap; settling releases the reservation and records the cost", async () => {
    const r = await revision();
    const inst = await svc.from("revisions").select("installation_id").eq("id", r.revisionId).single();
    const installationId = Number(inst.data!.installation_id);
    const day = "2026-12-14";
    const results = await Promise.all(Array.from({ length: 10 }, () => store.reserveReviewBudget(installationId, day, 0.3, 1)));
    expect(results.filter(Boolean)).toHaveLength(3); // 3 x 0.30 fits under 1.00; the 4th would not
    await store.settleReviewSpend(installationId, day, 0.3, 0.1);
    const spend = await svc.from("review_spend").select("cost_usd, reserved_usd, reviews").eq("installation_id", installationId).eq("day", day).single();
    expect(spend.data).toMatchObject({ reviews: 1 });
    expect(Number(spend.data!.cost_usd)).toBeCloseTo(0.1, 6);
    expect(Number(spend.data!.reserved_usd)).toBeCloseTo(0.6, 6);
    expect(await store.reserveReviewBudget(installationId, day, 0.3, 1)).toBe(true); // 0.1 + 0.6 + 0.3 = 1.0
    expect(await store.reserveReviewBudget(installationId, day, 0.01, 1)).toBe(false);
  });

  it("test_ac_118: job-bound reservations: anon refused, lease required, settled at most once, a dead run's reservation counted as spent (Codex P1)", async () => {
    for (const [fn, args] of [
      ["limpid_reserve_review_job", { p_job: 1, p_token: "00000000-0000-0000-0000-000000000000", p_day: "2026-12-14", p_amount: 0, p_cap: 1 }],
      ["limpid_settle_review_job", { p_job: 1, p_reservation: "00000000-0000-0000-0000-000000000000", p_actual: 0 }],
      ["limpid_review_budget_frees_soon", { p_installation: 1, p_day: "2026-12-14", p_amount: 0, p_cap: 1, p_now: new Date().toISOString() }],
    ] as [string, Record<string, unknown>][]) {
      expect(`${fn}: ${(await anon.rpc(fn, args)).error?.code}`).toBe(`${fn}: 42501`);
    }

    const r = await revision();
    const id = await store.enqueueReview(r.revisionId);
    const day = "2026-12-15";
    const t0 = new Date(Date.now() + 2 * 60 * 60_000);
    const [job] = (await store.takeReviewJobs(t0, new Date(t0.getTime() + 1_000), 1000)).filter((j) => j.id === id);
    await expect(store.reserveJobBudget({ ...job, leaseToken: "00000000-0000-0000-0000-000000000000" }, day, 0.1, 1)).rejects.toThrow();
    const dead = await store.reserveJobBudget(job, day, 0.4, 1); // ...then this run dies
    expect(dead).toEqual(expect.any(String));
    expect(await store.budgetFreesSoon(job.installationId, day, 0.9, 1, t0)).toBe(true); // T-025: its lease is live...
    expect(await store.budgetFreesSoon(job.installationId, day, 0.9, 1, new Date(t0.getTime() + 1_000))).toBe(false); // ...then it isn't

    const t1 = new Date(t0.getTime() + 5_000);
    const [again] = (await store.takeReviewJobs(t1, new Date(t1.getTime() + 120_000), 1000)).filter((j) => j.id === id);
    const fresh = await store.reserveJobBudget(again, day, 0.5, 1); // the 0.4 becomes spent first: 0.4 + 0.5 <= 1
    expect(fresh).toEqual(expect.any(String));
    expect(await store.settleJobSpend(id, dead!, 0)).toBe(false); // the dead run's late settle can't touch the new reservation
    expect(await store.settleJobSpend(id, fresh!, 0.2)).toBe(true);
    expect(await store.settleJobSpend(id, fresh!, 0.2)).toBe(false);

    const spend = await svc.from("review_spend").select("cost_usd, reserved_usd, reviews").eq("installation_id", job.installationId).eq("day", day).single();
    expect(Number(spend.data!.cost_usd)).toBeCloseTo(0.6, 6);
    expect(Number(spend.data!.reserved_usd)).toBeCloseTo(0, 6);
    expect(spend.data!.reviews).toBe(2);
    const row = await svc.from("review_jobs").select("reservation_id, reserved_usd, reserved_day").eq("id", id).single();
    expect(row.data).toMatchObject({ reservation_id: null, reserved_day: null });
  });

  describe("T-029: jobs that wait for keys, saved keys and reopened pull requests", () => {
    /** Later than every other test's lease in this file. Each call moves on, so nothing it needs is still leased. */
    let hours = 24;
    const HOUR = 3_600_000;
    const later = () => new Date(Date.now() + hours++ * HOUR);
    const takeAll = (now: Date) => store.takeReviewJobs(now, new Date(now.getTime() + 60_000), 1000);
    const rowOf = async (id: number) => (await svc.from("review_jobs").select("*").eq("id", id).single()).data as Record<string, unknown>;
    async function project() {
      const repo = { githubInstallationId: randomInt(1, 2 ** 40), githubRepoId: randomInt(1, 2 ** 40) };
      const input = { ...repo, accountLogin: "acme", fullName: "acme/demo", prNumber: 7, headSha: sha(), baseSha: sha(), policyVersion: `sha256:${randomBytes(32).toString("hex")}` };
      const { revisionId } = await store.syncRevision(input);
      return { repo, input, revisionId, id: await store.enqueueReview(revisionId), save: () => store.saveAiKey(repo, "Groq", "v1:test") };
    }
    async function take(id: number) {
      const job = (await takeAll(later())).find((j) => j.id === id);
      if (!job) throw new Error(`job ${id} wasn't due`);
      return job;
    }
    async function answer(revisionId: number, source: string, status: "pass" | "fail" | "error", mark: object = {}) {
      const { evidenceId } = await store.startAttempt(revisionId, "model_review", source, `test/${source}`);
      await store.finishAttempt(evidenceId, { status, blockingCount: status === "pass" ? 0 : 1, findings: [{ title: "t", ...mark }] });
    }
    const dead = async (id: number) => expect(await store.finishReviewJob(await take(id), 5, { dead: "HTTP 401" })).toBe("dead");

    it("AC-299: jobs are taken by when they are due, and those waiting for keys after all others", async () => {
      const waiting = await Promise.all(Array.from({ length: 30 }, project));
      const ours = new Set(waiting.map((w) => w.id));
      const due = new Date(Date.now() - HOUR);
      for (const job of (await takeAll(later())).filter((j) => ours.has(j.id))) {
        expect(await store.finishReviewJob(job, 0, { retryAt: due, error: "no keys" }, "no_ai_key")).toBe("retry");
      }
      const [slow, fresh] = [await project(), await project()];
      expect(await store.finishReviewJob(await take(slow.id), 1, { retryAt: new Date(Date.now() + HOUR), error: "later" })).toBe("retry");
      // `take` leased the rest too, so look once those leases are over.
      const order = (await takeAll(later())).map((j) => j.id);
      expect(order.indexOf(fresh.id)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(fresh.id)).toBeLessThan(order.indexOf(slow.id));
      const first = Math.min(...waiting.map((w) => order.indexOf(w.id)));
      expect(first).toBeGreaterThan(order.indexOf(slow.id));
      expect(order.filter((id) => ours.has(id))).toHaveLength(waiting.length); // none is dropped
    });

    it("AC-300: saving a key makes the repository's unanswered jobs due now with all their attempts, and no others", async () => {
      const [refused, elsewhere, failed, invalid, passed, half, old, closed] = await Promise.all(Array.from({ length: 8 }, project));
      for (const p of [refused, elsewhere, failed, invalid, old, closed]) await dead(p.id);
      await answer(refused.revisionId, "nvidia", "pass");
      await answer(refused.revisionId, "qwen", "error");
      await answer(failed.revisionId, "qwen", "fail");
      await answer(failed.revisionId, "qwen", "pass"); // the fail still counts
      await answer(invalid.revisionId, "qwen", "error", INVALID_REPLY);
      for (const p of [passed, half]) {
        await answer(p.revisionId, "qwen", "error");
        await answer(p.revisionId, "qwen", "pass");
        await answer(p.revisionId, "nvidia", p === half ? "error" : "pass");
        expect(await store.finishReviewJob(await take(p.id), 1, "done")).toBe("done");
      }
      await store.syncRevision({ ...old.input, headSha: sha() });
      await store.closePull(closed.repo.githubInstallationId, closed.repo.githubRepoId, 7);
      await store.saveAiKey({ ...elsewhere.repo, githubRepoId: elsewhere.repo.githubRepoId + 1 }, "Groq", "v1:test");
      await store.saveAiKey({ ...elsewhere.repo, githubInstallationId: elsewhere.repo.githubInstallationId + 1 }, "Groq", "v1:test");

      for (const p of [refused, failed, invalid, passed, half, old, closed]) await p.save();
      for (const p of [refused, half]) {
        const row = await rowOf(p.id);
        expect(row).toMatchObject({ status: "pending", attempts: 0, finished_at: null, lease_token: null, rerun: false });
        expect(Math.abs(Date.now() - Date.parse(row.next_attempt_at as string))).toBeLessThan(60_000);
      }
      for (const p of [elsewhere, failed, invalid, old, closed]) expect((await rowOf(p.id)).status).toBe("dead");
      expect((await rowOf(passed.id)).status).toBe("done");
    });

    it("AC-300: a refused key requeues nothing", async () => {
      const p = await project();
      await dead(p.id);
      expect(await store.saveAiKey(p.repo, "Groq", "not sealed").then(() => "saved", () => "refused")).toBe("refused");
      expect(await store.aiKeys(p.repo)).toEqual([]);
      expect((await rowOf(p.id)).status).toBe("dead");
    });

    it("AC-302: a key saved during a run keeps the lease and gets its own run, whatever the old one ends with", async () => {
      for (const outcome of [{ dead: "HTTP 401" }, { retryAt: new Date(Date.now() + 100 * 24 * HOUR), error: "HTTP 401" }, "done"] as const) {
        const p = await project();
        const now = later();
        const job = (await takeAll(now)).find((j) => j.id === p.id)!;
        await p.save();
        expect(await rowOf(p.id)).toMatchObject({ lease_token: job.leaseToken, rerun: true });
        expect((await takeAll(new Date(now.getTime() + 1_000))).some((j) => j.id === p.id)).toBe(false);
        expect(await store.finishReviewJob(job, 5, outcome)).toBe("retry");
        const again = await take(p.id);
        expect(again.attempts).toBe(0);
        // Only one more run, and nothing overrides a final answer.
        await p.save();
        await answer(p.revisionId, "qwen", "fail");
        expect(await store.finishReviewJob(again, 1, "done")).toBe("done");
        expect(await rowOf(p.id)).toMatchObject({ status: "done", rerun: false });
      }
    });

    it("AC-302: saving a key leaves a dead run's reservation to be counted as spent", async () => {
      const p = await project();
      const job = await take(p.id);
      const day = "2026-12-16";
      expect(await store.reserveJobBudget(job, day, 0.6, 1)).toEqual(expect.any(String)); // ...then this run dies
      await p.save();
      const again = await take(p.id);
      expect(again.leaseToken).not.toBe(job.leaseToken);
      expect(await store.reserveJobBudget(again, day, 0.5, 1)).toBeNull();
      expect(await store.finishReviewJob(job, 1, "done")).toBe("lost");
    });

    it("AC-301: a closed or moved PR's job runs again when its revision is seen open, unless it was finally answered", async () => {
      const [moved, gaveUp, answered, reopened] = await Promise.all(Array.from({ length: 4 }, project));
      expect(await store.finishReviewJob(await take(moved.id), 1, "done", "pr_moved")).toBe("done");
      await dead(gaveUp.id);
      await dead(reopened.id);
      await answer(answered.revisionId, "qwen", "fail");
      expect(await store.finishReviewJob(await take(answered.id), 1, "done")).toBe("done");
      await store.enqueueReview(gaveUp.revisionId);
      expect((await rowOf(gaveUp.id)).status).toBe("dead"); // an ordinary re-check
      for (const p of [gaveUp, answered]) await store.closePull(p.repo.githubInstallationId, p.repo.githubRepoId, 7);
      await store.requeueOnOpen(reopened.repo.githubInstallationId, reopened.repo.githubRepoId, 7);
      for (const p of [moved, gaveUp, answered, reopened]) {
        expect((await store.syncRevision(p.input)).revisionId).toBe(p.revisionId);
        expect(await store.enqueueReview(p.revisionId)).toBe(p.id);
        expect(await rowOf(p.id)).toMatchObject(p === answered ? { status: "done", requeue_on_open: false } : { status: "pending", attempts: 0, requeue_on_open: false });
      }
    });

    it("AC-299: jobs that a saved key made due go after all others", async () => {
      const [waiting, running] = [await project(), await project()];
      const now = later();
      const job = (await takeAll(now)).find((j) => j.id === running.id)!;
      await waiting.save();
      await running.save();
      expect(await store.finishReviewJob(job, 1, { retryAt: now, error: "HTTP 401" })).toBe("retry");
      await waiting.save(); // no lease or another run's: either way it goes last
      const fresh = await project();
      const order = (await takeAll(later())).map((j) => j.id);
      expect(order).toContain(fresh.id);
      for (const p of [waiting, running]) expect(order.indexOf(p.id)).toBeGreaterThan(order.indexOf(fresh.id));
    });

    it("AC-303: only the named repositories' keys are deleted, and none when none is named", async () => {
      const id = randomInt(1, 2 ** 40);
      const repos = Array.from({ length: 151 }, (_, n) => ({ githubInstallationId: id, githubRepoId: n + 1 }));
      await Promise.all(repos.map((r) => store.saveAiKey(r, "Groq", "v1:test")));
      const left = async () => (await svc.from("repo_ai_keys").select("github_repo_id").eq("github_installation_id", id)).data!.map((r) => Number(r.github_repo_id));
      await store.deleteInstallationKeys(id, []);
      expect(await left()).toHaveLength(151);
      await store.deleteInstallationKeys(id, repos.slice(0, 150).map((r) => r.githubRepoId));
      expect(await left()).toEqual([151]);
      await store.deleteInstallationKeys(id);
    });

    it("AC-303: an installation's keys go together, and no other's", async () => {
      const p = await project();
      const other = { ...p.repo, githubInstallationId: p.repo.githubInstallationId + 1 };
      await p.save();
      await store.saveAiKey({ ...p.repo, githubRepoId: p.repo.githubRepoId + 1 }, "OpenRouter", "v1:test");
      await store.saveAiKey(other, "Groq", "v1:test");
      for (let i = 0; i < 2; i++) await store.deleteInstallationKeys(p.repo.githubInstallationId);
      expect((await svc.from("repo_ai_keys").select("service").eq("github_installation_id", p.repo.githubInstallationId)).data).toEqual([]);
      expect(await store.aiKeys(other)).toHaveLength(1);
      expect((await rowOf(p.id)).status).toBe("pending"); // the ledger is untouched
      await store.deleteInstallationKeys(other.githubInstallationId);
    });

    it("AC-295: browsers can't call the new functions, and calls without p_note still work", async () => {
      const token = "00000000-0000-0000-0000-000000000000";
      const finish = { p_id: 1, p_token: token, p_attempts: 1, p_outcome: "done" };
      for (const [fn, args] of [
        ["limpid_review_unanswered", { p_revision: 1, p_status: "done" }],
        ["limpid_requeue_on_open", { p_installation: 1, p_github_repo: 1, p_pr: 1 }],
        ["limpid_finish_review_job", { ...finish, p_note: "no_ai_key" }],
      ] as [string, Record<string, unknown>][]) expect(`${fn}: ${(await anon.rpc(fn, args)).error?.code}`).toBe(`${fn}: 42501`);
      expect(await svc.rpc("limpid_finish_review_job", finish)).toMatchObject({ error: null, data: "lost" });
    });
  });
});
