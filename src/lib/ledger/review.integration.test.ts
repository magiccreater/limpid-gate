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
});
