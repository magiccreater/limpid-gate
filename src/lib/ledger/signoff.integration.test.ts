/**
 * T-013b on the LOCAL Amplify stack: sign-off writes in Postgres.
 *
 *   LIMPID_DB_TESTS=1 LIMPID_BACKEND_URL=http://localhost:<port> npx vitest run src/lib/ledger
 */
import { randomBytes, randomInt } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { PostgresLedgerStore } from "./store";

const RUN = process.env.LIMPID_DB_TESTS === "1";
const URL_ = process.env.LIMPID_BACKEND_URL ?? "";
const sha = () => randomBytes(20).toString("hex");
const octo = { userId: "u1", githubUserId: 1001, githubLogin: "octo" };

describe.skipIf(!RUN)("T-013b sign-off (local stack)", () => {
  let store: PostgresLedgerStore;
  let anon: ReturnType<typeof createClient>;

  beforeAll(() => {
    if (!["127.0.0.1", "localhost", "::1"].includes(new URL(URL_).hostname)) throw new Error(`Refusing non-local backend ${URL_}`);
    store = new PostgresLedgerStore(createClient(URL_, { awsCredentialsProvider: async () => ({ accessKeyId: "local", secretAccessKey: "local" }) }));
    anon = createClient(URL_, "hpk_v1.local", { auth: { authMode: "token", sessionStore: "memory" } });
  });

  const input = () => ({
    githubInstallationId: randomInt(1, 2 ** 40), accountLogin: "acme", githubRepoId: randomInt(1, 2 ** 40), fullName: "acme/demo",
    prNumber: 7, headSha: sha(), baseSha: sha(), policyVersion: `sha256:${randomBytes(32).toString("hex")}`,
  });

  it("test_ac_161: signs the current revision once per user, and bumps the version", async () => {
    const i = input();
    expect(await store.currentRevision(i.githubInstallationId, i.githubRepoId, 7)).toBeNull();
    const { revisionId } = await store.syncRevision(i);
    const { version } = await store.snapshot(revisionId);
    expect(await store.signOff(revisionId, version, octo)).toBe("signed");
    expect(await store.signOff(revisionId, version, octo)).toBe("already");
    const after = await store.snapshot(revisionId);
    expect(after).toMatchObject({ signedOff: true, current: true });
    expect(after.version).toBeGreaterThan(version);
    expect(await store.currentRevision(i.githubInstallationId, i.githubRepoId, 7)).toEqual({
      revisionId, fullName: "acme/demo", headSha: i.headSha, baseSha: i.baseSha, policyVersion: i.policyVersion,
      signoffs: [{ githubLogin: "octo", signedAt: expect.any(String) }],
    });
    // Another installation can't reach this repository's revision.
    expect(await store.currentRevision(i.githubInstallationId + 1, i.githubRepoId, 7)).toBeNull();
  });

  it("test_ac_162: refuses a changed ledger or a revision that is no longer current", async () => {
    const i = input();
    const { revisionId } = await store.syncRevision(i);
    const { version } = await store.snapshot(revisionId);
    await store.startAttempt(revisionId, "secret_scan", "limpid-scanner");
    expect(await store.signOff(revisionId, version, octo)).toBe("stale");
    const next = await store.syncRevision({ ...i, headSha: sha() });
    expect(await store.signOff(revisionId, (await store.snapshot(revisionId)).version, octo)).toBe("stale");
    expect((await store.snapshot(revisionId)).signedOff).toBe(false);
    expect((await store.snapshot(next.revisionId)).signedOff).toBe(false);
  });

  it("test_ac_163: browsers can't call the sign-off functions", async () => {
    const args = { p_revision: 1, p_version: 0, p_user: "u", p_github_user: 1, p_github_login: "x" };
    expect((await anon.rpc("limpid_sign_off", args)).error?.code).toBe("42501");
    expect((await anon.rpc("limpid_current_revision", { p_github_installation: 1, p_github_repo: 1, p_pr: 1 })).error?.code).toBe("42501");
  });
});
