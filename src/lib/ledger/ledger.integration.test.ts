/**
 * T-005 access rules, proved through the Data API on the LOCAL Amplify stack.
 *
 *   LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:<port> npx vitest run src/lib/ledger
 *
 * Skipped unless LIMPID_DB_TESTS=1. Refuses any non-loopback URL: the ledger is
 * append-only, so this test's rows can't be deleted afterwards. Each run uses
 * fresh ids; only the test users are deleted at the end. AC-008's catalog checks
 * call `aws amplifygen3 local db query`, so they need the CLI on PATH.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";

const RUN = process.env.LIMPID_DB_TESTS === "1";
const URL_ = process.env.LIMPID_BACKEND_URL ?? "";
const KEY = "hpk_v1.local";
const TABLES = [
  "installations", "installation_members", "repos", "pull_requests", "revisions",
  "evidence", "gate_decisions", "signoffs", "webhook_deliveries", "usage",
] as const;

type Client = ReturnType<typeof createClient>;
type Res = { data: unknown; error: { code?: string; message?: string } | null };
type Row = Record<string, number>;

const sha = () => randomBytes(20).toString("hex");
const policy = () => `sha256:${randomBytes(32).toString("hex")}`;
const bigId = () => randomInt(1, 2 ** 47);
const userClient = (): Client => createClient(URL_, KEY, { auth: { authMode: "token", sessionStore: "memory" } });

/** A request the database must refuse, with the Postgres code or message it must give. */
function refused(res: Res, why: string | RegExp) {
  expect(res.error, `expected refusal (${why}), got data ${JSON.stringify(res.data)}`).not.toBeNull();
  expect(`${res.error?.code ?? ""} ${res.error?.message ?? ""}`).toMatch(why);
}
const DENIED = /^42501 permission denied/;

function ok<T>(res: { data: T; error: unknown }): NonNullable<T> {
  expect(res.error, JSON.stringify(res.error)).toBeNull();
  return res.data as NonNullable<T>;
}

/** Runs SQL as the platform admin through the CLI (local stack only); returns rows. */
function sql(query: string): Record<string, string>[] {
  const out = execFileSync("aws", ["amplifygen3", "local", "db", "query", query], { encoding: "utf8" });
  return JSON.parse(out);
}

describe.skipIf(!RUN)("T-005 ledger access rules (local stack)", () => {
  let svc: Client;
  const clients: Record<"a" | "b" | "anon", Client> = {} as never;
  const admin = () => createServerAdmin({ baseUrl: `${URL_}/auth` });
  const users: Record<"a" | "b", { id: string; email: string }> = {} as never;
  // I: member A. J: member B. K: member A, then removed.
  const I: Row = {};
  const J: Row = {};
  const K: Row = {};

  async function seed(t: Row) {
    const inst = ok(await svc.from("installations").insert({ github_installation_id: bigId(), account_login: "t005" }).select("id").single());
    t.installation = inst.id;
    t.repo = ok(await svc.from("repos").insert({ installation_id: inst.id, github_repo_id: bigId(), full_name: "t005/demo", policy_version: policy() }).select("id").single()).id;
    t.pr = ok(await svc.from("pull_requests").insert({ installation_id: inst.id, repo_id: t.repo, number: 1, current_head_sha: sha() }).select("id").single()).id;
    t.revision = ok(await svc.from("revisions").insert({ installation_id: inst.id, pr_id: t.pr, head_sha: sha(), base_sha: sha(), policy_version: policy() }).select("id").single()).id;
    t.evidence = ok(
      await svc.from("evidence").insert({ installation_id: inst.id, revision_id: t.revision, kind: "ci_check", source: "verify", producer_app_id: 15368, attempt_num: 1, status: "pass" }).select("id").single(),
    ).id;
    t.running = ok(
      await svc.from("evidence").insert({ installation_id: inst.id, revision_id: t.revision, kind: "model_review", source: "anthropic", model_id: "au.anthropic.claude", attempt_num: 1, status: "running" }).select("id").single(),
    ).id;
    t.decision = ok(await svc.from("gate_decisions").insert({ installation_id: inst.id, revision_id: t.revision, decision: "pass" }).select("id").single()).id;
    t.signoff = ok(await svc.from("signoffs").insert({ installation_id: inst.id, revision_id: t.revision, user_id: `auditor-${randomBytes(3).toString("hex")}` }).select("id").single()).id;
    ok(await svc.from("usage").insert({ installation_id: inst.id, month: "2026-12-01", reviews: 1, cost_usd: 0.01 }));
  }

  beforeAll(async () => {
    const host = new URL(URL_).hostname;
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error(`Refusing non-local backend ${URL_}: ledger rows can't be deleted.`);

    svc = createClient(URL_, { awsCredentialsProvider: async () => ({ accessKeyId: "local", secretAccessKey: "local" }) });
    for (const name of ["a", "b"] as const) {
      const email = `t005-${name}-${randomBytes(4).toString("hex")}@example.test`;
      const password = randomBytes(18).toString("base64url");
      const created = await admin().createUser({ email, password, name: `T-005 ${name}` });
      expect(created.error, JSON.stringify(created.error)).toBeNull();
      users[name] = { id: (created.data as { user: { id: string } }).user.id, email };
      clients[name] = userClient();
      const signed = await clients[name].auth.signIn.email({ email, password });
      expect(signed.error, JSON.stringify(signed.error)).toBeNull();
    }
    clients.anon = userClient();

    await seed(I);
    await seed(J);
    await seed(K);
    ok(await svc.from("installation_members").insert({ installation_id: I.installation, user_id: users.a.id }));
    ok(await svc.from("installation_members").insert({ installation_id: K.installation, user_id: users.a.id }));
    ok(await svc.from("installation_members").insert({ installation_id: J.installation, user_id: users.b.id }));
  }, 60_000);

  afterAll(async () => {
    // Memberships cascade with the user; ledger rows stay (append-only by design).
    for (const u of Object.values(users)) await admin().deleteUser({ userId: u.id });
  });

  it("test_ac_001: a member's and anon's inserts into evidence and gate_decisions are refused (permission denied)", async () => {
    const marker = `forged-${randomBytes(4).toString("hex")}`;
    for (const who of ["a", "anon"] as const) {
      const c = clients[who];
      refused(
        (await c.from("evidence").insert({ installation_id: I.installation, revision_id: I.revision, kind: "model_review", source: marker, attempt_num: 1, status: "pass" })) as Res,
        DENIED,
      );
      refused((await c.from("gate_decisions").insert({ installation_id: I.installation, revision_id: I.revision, decision: "pass", reasons: [marker] })) as Res, DENIED);
      refused((await c.from("installation_members").insert({ installation_id: J.installation, user_id: users.a.id })) as Res, DENIED);
    }
    expect(ok(await svc.from("evidence").select("id").eq("source", marker))).toEqual([]);
    expect(ok(await svc.from("gate_decisions").select("id").filter("reasons", "cs", JSON.stringify([marker])))).toEqual([]);
  });

  it("test_ac_002: a member's updates and deletes are refused on every table, including in-flight evidence", async () => {
    const a = clients.a;
    const attempts: [string, number, Record<string, unknown>][] = [
      ["evidence", I.running, { status: "pass" }],
      ["gate_decisions", I.decision, { decision: "fail" }],
      ["signoffs", I.signoff, { user_id: users.a.id }],
      ["revisions", I.revision, { head_sha: sha() }],
      ["pull_requests", I.pr, { state: "merged" }],
      ["repos", I.repo, { full_name: "evil/repo" }],
      ["installations", I.installation, { plan: "business" }],
    ];
    for (const [table, id, patch] of attempts) {
      refused((await a.from(table).update(patch).eq("id", id).select("id")) as Res, DENIED);
      refused((await a.from(table).delete().eq("id", id).select("id")) as Res, DENIED);
    }
    refused((await a.from("installation_members").delete().eq("installation_id", I.installation).select("user_id")) as Res, DENIED);

    expect(ok(await svc.from("evidence").select("status").eq("id", I.running).single()).status).toBe("running");
    expect(ok(await svc.from("pull_requests").select("state").eq("id", I.pr).single()).state).toBe("open");
    expect(ok(await svc.from("installation_members").select("user_id").eq("installation_id", I.installation))).toHaveLength(1);
  });

  it("test_ac_003: a member reads only their installations; a non-member sees none; anon is refused", async () => {
    const all = (k: string) => [I[k], J[k], K[k]];
    for (const [table, key] of [
      ["evidence", "evidence"],
      ["gate_decisions", "decision"],
      ["revisions", "revision"],
      ["pull_requests", "pr"],
      ["repos", "repo"],
      ["signoffs", "signoff"],
      ["installations", "installation"],
    ] as const) {
      const seen = (who: "a" | "b") => clients[who].from(table).select("id").in("id", all(key));
      const ids = (rows: unknown) => (rows as { id: number }[]).map((r) => r.id).sort((x, y) => x - y);
      expect(ids(ok(await seen("a"))), `${table} as A (member of I and K)`).toEqual([I[key], K[key]].sort((x, y) => x - y));
      expect(ids(ok(await seen("b"))), `${table} as B (member of J)`).toEqual([J[key]]);
      refused((await clients.anon.from(table).select("id").in("id", all(key))) as Res, DENIED);
    }
    const usage = ok(await clients.a.from("usage").select("installation_id").in("installation_id", all("installation"))) as { installation_id: number }[];
    expect(usage.map((r) => r.installation_id).sort((x, y) => x - y)).toEqual([I.installation, K.installation].sort((x, y) => x - y));
    // A sees only their own memberships, never B's.
    const mem = ok(await clients.a.from("installation_members").select("user_id, installation_id").in("installation_id", all("installation"))) as { user_id: string }[];
    expect(new Set(mem.map((m) => m.user_id))).toEqual(new Set([users.a.id]));
    refused((await clients.a.from("webhook_deliveries").select("delivery_id").limit(1)) as Res, DENIED);
  });

  it("test_ac_003b: removing a membership removes read access at once", async () => {
    expect(ok(await clients.a.from("evidence").select("id").eq("id", K.evidence))).toHaveLength(1);
    ok(await svc.from("installation_members").delete().eq("installation_id", K.installation).eq("user_id", users.a.id));
    expect(ok(await clients.a.from("evidence").select("id").eq("id", K.evidence))).toEqual([]);
    expect(ok(await clients.a.from("installations").select("id").eq("id", K.installation))).toEqual([]);
  });

  it("test_ac_004: gate_decisions and signoffs refuse update and delete, even for service_role", async () => {
    refused((await svc.from("gate_decisions").update({ decision: "fail" }).eq("id", J.decision)) as Res, /append-only/);
    refused((await svc.from("gate_decisions").delete().eq("id", J.decision)) as Res, /append-only/);
    refused((await svc.from("signoffs").update({ user_id: "someone-else" }).eq("id", J.signoff)) as Res, /append-only/);
    refused((await svc.from("signoffs").delete().eq("id", J.signoff)) as Res, /append-only/);
    expect(ok(await svc.from("gate_decisions").select("decision").eq("id", J.decision).single()).decision).toBe("pass");
    expect(ok(await svc.from("signoffs").select("id").eq("id", J.signoff))).toHaveLength(1);
  });

  it("test_ac_009: parents can't be rewritten: revisions are immutable, PR/repo/installation identity is fixed", async () => {
    refused((await svc.from("revisions").update({ head_sha: sha() }).eq("id", J.revision)) as Res, /append-only/);
    refused((await svc.from("revisions").update({ policy_version: policy() }).eq("id", J.revision)) as Res, /append-only/);
    refused((await svc.from("pull_requests").update({ number: 99 }).eq("id", J.pr)) as Res, /pull_requests\.number is immutable/);
    refused((await svc.from("pull_requests").update({ repo_id: I.repo }).eq("id", J.pr)) as Res, /immutable/);
    refused((await svc.from("repos").update({ github_repo_id: bigId() }).eq("id", J.repo)) as Res, /repos\.github_repo_id is immutable/);
    refused((await svc.from("installations").update({ github_installation_id: bigId() }).eq("id", J.installation)) as Res, /immutable/);
    // What the gate must still be able to change:
    ok(await svc.from("pull_requests").update({ current_head_sha: sha(), state: "open", updated_at: new Date().toISOString() }).eq("id", J.pr));
    ok(await svc.from("repos").update({ policy_version: policy() }).eq("id", J.repo));
  });

  it("test_ac_010: the database stamps decision, sign-off and evidence times, ignoring the caller's", async () => {
    const backdated = "2000-01-01T00:00:00Z";
    const before = Date.now() - 60_000;
    const gd = ok(await svc.from("gate_decisions").insert({ installation_id: J.installation, revision_id: J.revision, decision: "fail", evaluated_at: backdated }).select("evaluated_at").single());
    const so = ok(await svc.from("signoffs").insert({ installation_id: J.installation, revision_id: J.revision, user_id: `late-${randomBytes(3).toString("hex")}`, signed_at: backdated }).select("signed_at").single());
    const ev = ok(
      await svc.from("evidence").insert({ installation_id: J.installation, revision_id: J.revision, kind: "secret_scan", source: "limpid-scanner", attempt_num: 1, status: "pass", created_at: backdated, completed_at: backdated }).select("created_at, completed_at").single(),
    );
    const after = Date.now() + 60_000;
    for (const t of [gd.evaluated_at, so.signed_at, ev.created_at, ev.completed_at]) {
      expect(Date.parse(t)).toBeGreaterThan(before);
      expect(Date.parse(t)).toBeLessThan(after);
    }
    // A future-dated caller value is ignored too.
    const future = ok(await svc.from("gate_decisions").insert({ installation_id: J.installation, revision_id: J.revision, decision: "fail", evaluated_at: "2999-01-01T00:00:00Z" }).select("evaluated_at").single());
    expect(Date.parse(future.evaluated_at)).toBeLessThan(after);
  });

  it("test_ac_005_ac_011: in-flight evidence moves forward once, keeps its provenance, then is frozen", async () => {
    const ev = ok(
      await svc.from("evidence").insert({ installation_id: J.installation, revision_id: J.revision, kind: "model_review", source: "amazon-nova", model_id: "au.amazon.nova-pro-v1:0", attempt_num: 1, status: "pending" }).select("id").single(),
    );
    refused((await svc.from("evidence").delete().eq("id", ev.id)) as Res, /never deleted/);
    refused((await svc.from("evidence").update({ attempt_num: 2 }).eq("id", ev.id)) as Res, /identity/);
    ok(await svc.from("evidence").update({ status: "running" }).eq("id", ev.id));
    refused((await svc.from("evidence").update({ model_id: "au.anthropic.claude" }).eq("id", ev.id)) as Res, /identity/);
    refused((await svc.from("evidence").update({ producer_app_id: 999 }).eq("id", ev.id)) as Res, /identity/);
    refused((await svc.from("evidence").update({ status: "pending" }).eq("id", ev.id)) as Res, /running to pending/);
    const done = ok(await svc.from("evidence").update({ status: "pass" }).eq("id", ev.id).select("completed_at").single());
    expect(done.completed_at).not.toBeNull();
    refused((await svc.from("evidence").update({ status: "fail" }).eq("id", ev.id)) as Res, /is final/);
    refused((await svc.from("evidence").delete().eq("id", ev.id)) as Res, /is final/);
  });

  it("test_ac_006: duplicates, bad values, bad SHAs and cross-installation rows are refused", async () => {
    const rev = ok(await svc.from("revisions").select("*").eq("id", J.revision).single());
    const DUP = /^23505 /;
    const CHECK = /^23514 /;
    const FK = /^23503 /;
    refused((await svc.from("revisions").insert({ installation_id: rev.installation_id, pr_id: rev.pr_id, head_sha: rev.head_sha, base_sha: rev.base_sha, policy_version: rev.policy_version })) as Res, DUP);
    const ev = { installation_id: J.installation, revision_id: J.revision, kind: "ci_check", source: "verify", producer_app_id: 15368, status: "pending" };
    refused((await svc.from("evidence").insert({ ...ev, attempt_num: 1 })) as Res, DUP);
    refused((await svc.from("evidence").insert({ ...ev, attempt_num: 0 })) as Res, CHECK);
    refused((await svc.from("evidence").insert({ ...ev, attempt_num: 7, kind: "vibes" })) as Res, CHECK);
    refused((await svc.from("evidence").insert({ ...ev, attempt_num: 8, status: "approved" })) as Res, CHECK);
    refused((await svc.from("gate_decisions").insert({ installation_id: J.installation, revision_id: J.revision, decision: "maybe" })) as Res, CHECK);
    const r = { installation_id: J.installation, pr_id: J.pr, policy_version: policy() };
    refused((await svc.from("revisions").insert({ ...r, head_sha: sha().slice(1), base_sha: sha() })) as Res, CHECK);
    refused((await svc.from("revisions").insert({ ...r, head_sha: sha(), base_sha: sha() + "0" })) as Res, CHECK);
    refused((await svc.from("revisions").insert({ ...r, head_sha: sha().toUpperCase(), base_sha: sha() })) as Res, CHECK);
    refused((await svc.from("pull_requests").update({ current_head_sha: "not-a-sha" }).eq("id", J.pr)) as Res, CHECK);
    const signer = `once-${randomBytes(3).toString("hex")}`;
    ok(await svc.from("signoffs").insert({ installation_id: J.installation, revision_id: J.revision, user_id: signer }));
    refused((await svc.from("signoffs").insert({ installation_id: J.installation, revision_id: J.revision, user_id: signer })) as Res, DUP);
    // Every child claiming installation I for a parent of installation J is refused.
    refused((await svc.from("pull_requests").insert({ installation_id: I.installation, repo_id: J.repo, number: 2, current_head_sha: sha() })) as Res, FK);
    refused((await svc.from("revisions").insert({ installation_id: I.installation, pr_id: J.pr, head_sha: sha(), base_sha: sha(), policy_version: policy() })) as Res, FK);
    refused((await svc.from("evidence").insert({ installation_id: I.installation, revision_id: J.revision, kind: "ci_check", source: "x", producer_app_id: 15368, attempt_num: 1 })) as Res, FK);
    refused((await svc.from("gate_decisions").insert({ installation_id: I.installation, revision_id: J.revision, decision: "pass" })) as Res, FK);
    refused((await svc.from("signoffs").insert({ installation_id: I.installation, revision_id: J.revision, user_id: "x" })) as Res, FK);
  });

  it("test_ac_012: a repo re-registers under a replacement installation; its history stays in the old one", async () => {
    // J's repo, with retained PR history, is reinstalled as a new GitHub installation that user A belongs to.
    const old = ok(await svc.from("repos").select("github_repo_id, full_name").eq("id", J.repo).single());
    const replacement = ok(await svc.from("installations").insert({ github_installation_id: bigId(), account_login: "t005" }).select("id").single()).id;
    ok(await svc.from("installation_members").insert({ installation_id: replacement, user_id: users.a.id }));
    const rebound = ok(
      await svc.from("repos").insert({ installation_id: replacement, github_repo_id: old.github_repo_id, full_name: old.full_name, policy_version: policy() }).select("id").single(),
    ).id;
    ok(await svc.from("pull_requests").insert({ installation_id: replacement, repo_id: rebound, number: 1, current_head_sha: sha() }));
    // One binding per installation.
    refused((await svc.from("repos").insert({ installation_id: replacement, github_repo_id: old.github_repo_id, full_name: old.full_name, policy_version: policy() })) as Res, /^23505 /);

    // A sees the new binding only; B (the old installation) still sees the history and not the new binding.
    const aRepos = ok(await clients.a.from("repos").select("id").eq("github_repo_id", old.github_repo_id)) as { id: number }[];
    expect(aRepos.map((r) => r.id)).toEqual([rebound]);
    expect(ok(await clients.a.from("pull_requests").select("id").eq("repo_id", J.repo))).toEqual([]);
    expect(ok(await clients.a.from("revisions").select("id").eq("id", J.revision))).toEqual([]);
    const bRepos = ok(await clients.b.from("repos").select("id").eq("github_repo_id", old.github_repo_id)) as { id: number }[];
    expect(bRepos.map((r) => r.id)).toEqual([J.repo]);
    expect(ok(await clients.b.from("pull_requests").select("id").eq("repo_id", J.repo))).toHaveLength(1);
  });

  it("test_ac_007: a webhook delivery id is recorded once", async () => {
    const delivery_id = `t005-${randomBytes(8).toString("hex")}`;
    ok(await svc.from("webhook_deliveries").insert({ delivery_id, event: "pull_request" }));
    refused((await svc.from("webhook_deliveries").insert({ delivery_id, event: "pull_request" })) as Res, /^23505 /);
  });

  it("test_ac_008: catalog: RLS on, privileges exactly as designed, owner is the platform admin, TRUNCATE refused", () => {
    const list = TABLES.map((t) => `'${t}'`).join(",");
    const rls = sql(`select relname, relrowsecurity::text as rls from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname in (${list})`);
    expect(rls).toHaveLength(TABLES.length);
    expect(rls.every((r) => r.rls === "true" || r.rls === "t")).toBe(true);

    const grants = sql(
      `select grantee, table_name, string_agg(privilege_type, ',' order by privilege_type) as privs from information_schema.role_table_grants where table_schema = 'public' and table_name in (${list}) and grantee in ('anon','authenticated','service_role') group by 1, 2`,
    );
    const of = (role: string) => grants.filter((g) => g.grantee === role);
    expect(of("anon")).toEqual([]);
    // authenticated: exactly SELECT on the nine readable tables, nothing on webhook_deliveries.
    expect(of("authenticated").map((g) => `${g.table_name}:${g.privs}`).sort()).toEqual(
      TABLES.filter((t) => t !== "webhook_deliveries").map((t) => `${t}:SELECT`).sort(),
    );
    for (const g of of("service_role")) expect(g.privs, g.table_name).not.toMatch(/TRUNCATE|TRIGGER|REFERENCES/);
    expect(sql(`select table_name from information_schema.role_table_grants where table_schema = 'public' and table_name in (${list}) and grantee = 'PUBLIC'`)).toEqual([]);

    // Every guard trigger exists (the cascade below would hide a missing revisions_no_truncate).
    const triggers = sql(`select tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled = 'O'`).map((r) => r.tgname);
    for (const name of [
      "gate_decisions_append_only", "gate_decisions_no_truncate", "gate_decisions_stamp",
      "signoffs_append_only", "signoffs_no_truncate", "signoffs_stamp",
      "evidence_guard", "evidence_no_truncate", "evidence_stamp",
      "revisions_immutable", "revisions_no_truncate", "revisions_stamp",
      "pull_requests_identity", "repos_identity", "installations_identity",
    ]) expect(triggers, `trigger ${name} enabled`).toContain(name);

    const owners = sql(`select distinct tableowner from pg_tables where schemaname = 'public' and tablename in (${list})`);
    expect(owners.map((o) => o.tableowner)).not.toContain("service_role");

    // Even the table owner can't truncate the ledger. If it ever could, the raise rolls the truncate back.
    for (const t of ["gate_decisions", "signoffs", "evidence", "revisions"]) {
      let message = "";
      try {
        sql(`do $$ begin truncate public.${t} cascade; raise exception 'TRUNCATED ${t}'; end $$`);
      } catch (e) {
        message = String((e as { stderr?: string; stdout?: string }).stderr ?? "") + String((e as { stdout?: string }).stdout ?? "");
      }
      expect(message, `truncate ${t}`).toMatch(/append-only/);
      expect(message).not.toMatch(/TRUNCATED/);
    }
  }, 120_000);
});
