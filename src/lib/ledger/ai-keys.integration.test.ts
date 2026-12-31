/**
 * T-029 on the LOCAL Amplify stack: repositories' own AI keys in Postgres.
 *
 *   LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:<port> npx vitest run src/lib/ledger
 */
import { randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";
import { openKeys, sealKey } from "../ai-keys/vault";
import { NO_AI_KEY, PostgresLedgerStore, type RepoId } from "./store";

const RUN = process.env.LIMPID_DB_TESTS === "1";
const URL_ = process.env.LIMPID_BACKEND_URL ?? "";
const master = randomBytes(32);
const key = (name: string) => ["test", name, randomBytes(12).toString("hex")].join("-");
const newRepo = (): RepoId => ({ githubInstallationId: randomInt(1, 2 ** 40), githubRepoId: randomInt(1, 2 ** 40) });

describe.skipIf(!RUN)("T-029 repo_ai_keys (local stack)", () => {
  let svc: ReturnType<typeof createClient>;
  let store: PostgresLedgerStore;
  let anon: ReturnType<typeof createClient>;
  let member: ReturnType<typeof createClient>;
  let userId = "";
  const admin = () => createServerAdmin({ baseUrl: `${URL_}/auth` });

  beforeAll(async () => {
    if (!["127.0.0.1", "localhost", "::1"].includes(new URL(URL_).hostname)) throw new Error(`Refusing non-local backend ${URL_}`);
    const browser = () => createClient(URL_, "hpk_v1.local", { auth: { authMode: "token", sessionStore: "memory" } });
    svc = createClient(URL_, { awsCredentialsProvider: async () => ({ accessKeyId: "local", secretAccessKey: "local" }) });
    store = new PostgresLedgerStore(svc);
    anon = browser();
    member = browser();
    const email = `t029-${randomBytes(4).toString("hex")}@example.test`;
    const password = randomBytes(18).toString("base64url");
    const created = await admin().createUser({ email, password, name: "T-029" });
    expect(created.error, JSON.stringify(created.error)).toBeNull();
    userId = (created.data as { user: { id: string } }).user.id;
    const signed = await member.auth.signIn.email({ email, password });
    expect(signed.error, JSON.stringify(signed.error)).toBeNull();
  }, 60_000);
  afterAll(async () => {
    if (userId) await admin().deleteUser({ userId });
  });

  it("saves, replaces and deletes one repository's keys, and no other repository or installation sees them", async () => {
    const repo = newRepo();
    const elsewhere = { ...repo, githubInstallationId: repo.githubInstallationId + 1 };
    expect(await store.aiKeys(repo)).toEqual([]);
    const [first, second] = [key("first"), key("second")];
    await store.saveAiKey(repo, "Groq", sealKey(master, repo, "Groq", first));
    const [saved] = await store.aiKeys(repo);
    expect(Math.abs(Date.now() - Date.parse(saved.savedAt))).toBeLessThan(60_000);
    await store.saveAiKey(repo, "Groq", sealKey(master, repo, "Groq", second));
    await store.saveAiKey(repo, "OpenRouter", sealKey(master, repo, "OpenRouter", first));
    expect(await openKeys(store, master, repo)).toEqual({ Groq: second, OpenRouter: first });
    const replaced = (await store.aiKeys(repo)).find((r) => r.service === "Groq")!;
    expect(Date.parse(replaced.savedAt)).toBeGreaterThan(Date.parse(saved.savedAt));
    expect(await store.aiKeys(elsewhere)).toEqual([]);
    expect(await store.aiKeys({ ...repo, githubRepoId: repo.githubRepoId + 1 })).toEqual([]);

    // AC-294: a row copied inside the database doesn't open.
    await store.saveAiKey(elsewhere, "Groq", replaced.sealed);
    expect(await openKeys(store, master, elsewhere)).toEqual({});

    await store.deleteAiKey(repo, "Groq");
    await store.deleteAiKey(repo, "Groq");
    expect(await openKeys(store, master, repo)).toEqual({ OpenRouter: first });
    expect(await store.aiKeys(elsewhere)).toHaveLength(1); // only that repository's row
    await store.deleteAiKey(repo, "OpenRouter");
    await store.deleteAiKey(elsewhere, "Groq");
    expect((await svc.from("repo_ai_keys").select("service").eq("github_repo_id", repo.githubRepoId)).data).toEqual([]);
  });

  it("test_ac_295: browsers, signed in or not, can't read, write or delete keys", async () => {
    const repo = newRepo();
    await store.saveAiKey(repo, "Groq", sealKey(master, repo, "Groq", key("kept")));
    const row = { github_installation_id: repo.githubInstallationId, github_repo_id: repo.githubRepoId, service: "OpenRouter", sealed_key: "v1:x" };
    const args = { p_installation: repo.githubInstallationId, p_github_repo: repo.githubRepoId, p_service: "Groq", p_sealed: "v1:x" };
    for (const browser of [anon, member]) {
      const answers = [
        await browser.from("repo_ai_keys").select("*").limit(1),
        await browser.from("repo_ai_keys").select("saved_at").limit(1),
        await browser.from("repo_ai_keys").insert(row),
        await browser.from("repo_ai_keys").update({ sealed_key: "v1:x" }).eq("github_repo_id", repo.githubRepoId),
        await browser.from("repo_ai_keys").delete().eq("github_repo_id", repo.githubRepoId),
        await browser.rpc("limpid_save_ai_key", args),
      ];
      expect(answers.map((a) => a.error?.code)).toEqual(Array(6).fill("42501"));
    }
    expect((await openKeys(store, master, repo)).Groq).toBeDefined();
    await store.deleteAiKey(repo, "Groq");
  });

  it("refuses a value that isn't sealed or an unknown service, without repeating it", async () => {
    const plain = key("plain");
    for (const [service, value] of [["Groq", plain], ["Other", `v1:${plain}`]]) {
      const error = await store.saveAiKey(newRepo(), service, value).then(() => null, (e: Error) => e);
      expect(error?.message).toContain("23514");
      expect(error?.message).not.toContain(plain);
    }
  });

  it("AC-292: an error for a missing key is told apart from an invalid reply", async () => {
    const sha = () => randomBytes(20).toString("hex");
    const { revisionId } = await store.syncRevision({ ...newRepo(), accountLogin: "acme", fullName: "acme/demo", prNumber: 7, headSha: sha(), baseSha: sha(), policyVersion: `sha256:${randomBytes(32).toString("hex")}` });
    const { evidenceId } = await store.startAttempt(revisionId, "model_review", "qwen", "test/qwen");
    await store.finishAttempt(evidenceId, { status: "error", blockingCount: 1, findings: [{ title: "AI key missing", ...NO_AI_KEY }] });
    expect(await store.keylessReviews(revisionId)).toEqual([{ source: "qwen", attemptNum: 1 }]);
    expect(await store.invalidReviews(revisionId)).toEqual([]);
  });
});
