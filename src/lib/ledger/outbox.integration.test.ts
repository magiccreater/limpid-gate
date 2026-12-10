/**
 * T-006 on the LOCAL Amplify stack: the Postgres ledger store behind the real
 * webhook handler (GitHub faked), and access rules for the server-only tables.
 *
 *   LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:<port> npx vitest run src/lib/ledger
 */
import { createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";
import { drainOutbox } from "../gate/outbox";
import { GATE_CHECK_NAME } from "../gate/reconcile";
import { parseTrustedChecks, type ObservedCheckRun } from "../gate/spike";
import { handleWebhook, outboxSender, type RepoGitHub, type WebhookDeps } from "../github/webhook-handler";
import { PostgresLedgerStore, type Verdict } from "./store";

const RUN = process.env.LIMPID_DB_TESTS === "1";
const URL_ = process.env.LIMPID_BACKEND_URL ?? "";
const SECRET = "t006-local-secret";
const sha = () => randomBytes(20).toString("hex");

class FakeRepo implements RepoGitHub {
  runs: ObservedCheckRun[] = [];
  published: { sha: string; verdict: Verdict }[] = [];
  calls = 0;
  failPublishes = 0;
  constructor(public headSha: string) {
    this.runs.push({ id: 1, name: "verify", headSha, status: "completed", conclusion: "success", producerAppId: 15368 });
  }
  async getPull() {
    this.calls++;
    return { number: 1, state: "open" as const, headSha: this.headSha, isFork: false };
  }
  async listCheckRuns(s: string) {
    this.calls++;
    const runs = this.runs.filter((r) => r.headSha === s);
    return { runs, complete: true, totalCount: runs.length };
  }
  async openPullsForCommit() {
    return [1];
  }
  async publishCheck(s: string, check: { verdict: Verdict }) {
    this.calls++;
    if (this.failPublishes-- > 0) throw new Error("GitHub POST /check-runs failed: 503");
    this.published.push({ sha: s, verdict: check.verdict });
    this.runs.push({ id: this.runs.length + 1, name: GATE_CHECK_NAME, headSha: s, status: "completed", conclusion: check.verdict === "pass" ? "success" : "failure", producerAppId: 777 });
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

describe.skipIf(!RUN)("T-006 ledger store and outbox (local stack)", () => {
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

  it("test_ac_006: a signed-in user and anon can't read or write publish_outbox or webhook_deliveries", async () => {
    for (const c of [user, anon]) {
      for (const table of ["publish_outbox", "webhook_deliveries"]) {
        const read = await c.from(table).select("*").limit(1);
        expect(`${read.error?.code} ${read.error?.message}`).toMatch(/^42501 permission denied/);
      }
      const write = await c.from("publish_outbox").insert({ github_installation_id: 1, owner: "a", repo: "b", pr_number: 1, head_sha: sha(), verdict: "pass", title: "forged", summary: "" });
      expect(write.error?.code).toBe("42501");
      const del = await c.from("webhook_deliveries").insert({ delivery_id: `forged-${randomBytes(4).toString("hex")}`, event: "x" });
      expect(del.error?.code).toBe("42501");
    }
  });

  it("test_ac_008: the real handler on the Postgres store processes a delivery once and records its outbox row", async () => {
    const head = sha();
    const gh = new FakeRepo(head);
    const deps: WebhookDeps = { secret: SECRET, trusted: parseTrustedChecks("15368:verify"), ourAppId: 777, store, github: async () => gh, log: () => {} };
    const id = `t006-${randomBytes(8).toString("hex")}`;
    const payload = { action: "opened", installation: { id: 4242 }, repository: { name: "demo", owner: { login: "acme" } }, pull_request: { number: 1 } };

    expect((await handleWebhook(signed(id, payload), deps)).status).toBe(200);
    const calls = gh.calls;
    const again = await handleWebhook(signed(id, payload), deps);
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    expect(gh.calls).toBe(calls);

    const d = await svc.from("webhook_deliveries").select("status, attempts, processed_at").eq("delivery_id", id).single();
    expect(d.data).toMatchObject({ status: "processed", attempts: 1 });
    expect(d.data?.processed_at).not.toBeNull();
    const rows = await svc.from("publish_outbox").select("status, verdict, attempts, finished_at").eq("head_sha", head);
    expect(rows.data).toHaveLength(1);
    expect(rows.data?.[0]).toMatchObject({ status: "sent", verdict: "pass", attempts: 1 });
  });

  it("the Postgres store retries a failed delivery and backs off a failed publish", async () => {
    const id = `t006-${randomBytes(8).toString("hex")}`;
    expect(await store.claimDelivery(id, "pull_request")).toEqual({ kind: "new", attempts: 1 });
    await store.finishDelivery(id, { ok: false, error: "GitHub 502" });
    expect(await store.claimDelivery(id, "pull_request")).toEqual({ kind: "retry", attempts: 2 });
    await store.finishDelivery(id, { ok: true });
    expect(await store.claimDelivery(id, "pull_request")).toEqual({ kind: "duplicate", attempts: 2 });

    const head = sha();
    const gh = new FakeRepo(head);
    gh.failPublishes = 1;
    const rowId = await store.enqueuePublish({ githubInstallationId: 4242, owner: "acme", repo: "demo", prNumber: 1, headSha: head, verdict: "fail", title: "Evidence failed", summary: "x" });
    const first = await drainOutbox(store, outboxSender({ github: async () => gh }));
    expect(first.retried).toContain(rowId);
    const row = await svc.from("publish_outbox").select("status, attempts, next_attempt_at, last_error").eq("id", rowId).single();
    expect(row.data).toMatchObject({ status: "pending", attempts: 1 });
    expect(Date.parse(row.data!.next_attempt_at as string)).toBeGreaterThan(Date.now());
    expect(row.data?.last_error).toMatch(/503/);
    // Not due yet: a drain now doesn't take it.
    expect((await drainOutbox(store, outboxSender({ github: async () => gh }))).sent).not.toContain(rowId);
  });

  it("two drains racing for the same due row: only one leases it", async () => {
    const head = sha();
    const rowId = await store.enqueuePublish({ githubInstallationId: 4242, owner: "acme", repo: "demo", prNumber: 1, headSha: head, verdict: "pass", title: "Fresh evidence passed", summary: "" });
    const now = new Date(Date.now() + 1_000);
    const lease = new Date(now.getTime() + 60_000);
    const [a, b] = await Promise.all([store.takeDue(now, lease, 50), store.takeDue(now, lease, 50)]);
    const winners = [a, b].filter((rows) => rows.some((r) => r.id === rowId));
    expect(winners).toHaveLength(1);
  });
});
