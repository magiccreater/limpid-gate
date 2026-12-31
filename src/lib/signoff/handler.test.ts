import { beforeEach, describe, expect, it, vi } from "vitest";
import { ledgerDecider } from "../gate/ledger-decider";
import type { PullSnapshot } from "../gate/reconcile";
import { parseRepoPolicy } from "../gate/repo-policy";
import { gatePolicyFor } from "../github/webhook-handler";
import { MemoryLedgerStore } from "../ledger/store";
import { handleSignoff, type SignoffDeps, type SignoffView } from "./handler";

const CI = 15368;
const ref = { githubInstallationId: 42, owner: "acme", repo: "demo" };
const params = { owner: "acme", repo: "demo", number: "7" };
const trusted = [{ appId: CI, name: "verify" }];
const POLICY = "version: 1\nhuman_signoff: true";

let store: MemoryLedgerStore;
let pull: PullSnapshot;
let deps: SignoffDeps;
let conclusion: string | null;
const decide = () => {
  const run = { id: 1, name: "verify", headSha: pull.headSha, status: conclusion ? "completed" : "in_progress", conclusion, producerAppId: CI, startedAt: new Date().toISOString() };
  return ledgerDecider(store, ref, gatePolicyFor(trusted))(pull, [run]);
};
const get = async (over: Partial<SignoffDeps> = {}) => handleSignoff(new Request("https://app.example/x"), params, { ...deps, ...over });
const post = (body: unknown, over: Partial<SignoffDeps> = {}, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) =>
  handleSignoff(new Request("https://app.example/x", { method: "POST", body: JSON.stringify(body), headers }), params, { ...deps, ...over });
const view = async () => (await (await get()).json()) as SignoffView;

beforeEach(() => {
  store = new MemoryLedgerStore();
  conclusion = "success";
  pull = { number: 7, state: "open", headSha: "a".repeat(40), baseSha: "b".repeat(40), isFork: false, baseRepoId: 99, repoPolicy: parseRepoPolicy(POLICY) };
  deps = {
    store,
    trusted,
    log: () => {},
    signer: async () => ({ userId: "u1", githubUserId: 1001 }),
    repo: async () => ({ githubInstallationId: 42, getPull: async () => pull, writerLogin: async (id) => (id === 1001 ? "octo" : null) }),
    reconcile: vi.fn(async () => void (await decide())),
  };
});

describe("sign-off (T-013b)", () => {
  it("AC-151: with evidence ready, a writer's sign-off turns the gate green and is recorded", async () => {
    expect((await decide()).kind).toBe("pending");
    const seen = await view();
    expect(seen).toMatchObject({ state: "ready", login: "octo", signoffs: [], headSha: pull.headSha });
    expect(seen.steps!.map((s) => [s.name, s.status])).toEqual([["CI: verify", "passed"], ["Human sign-off", "action"]]);
    const res = await post({ revisionId: seen.revisionId });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toMatchObject({ signed: true, published: true, view: { state: "signed", signoffs: [{ githubLogin: "octo" }] } });
    expect(store.decisions.at(-1)!.decision).toBe("pass");
    // Signing twice changes nothing.
    expect((await post({ revisionId: seen.revisionId })).status).toBe(409);
    expect(store.signoffs).toHaveLength(1);
  });

  it("AC-152: signed out, no GitHub account, no write access, not installed or no such PR: nothing is written", async () => {
    await decide();
    const { revisionId } = await view();
    const repo = (await deps.repo("acme", "demo"))!;
    const cases: [Partial<SignoffDeps>, number][] = [
      [{ signer: async () => null }, 401],
      [{ signer: async () => ({ userId: "u1", githubUserId: null }) }, 403],
      [{ signer: async () => ({ userId: "u2", githubUserId: 2002 }) }, 404],
      [{ repo: async () => null }, 404],
      [{ repo: async () => ({ ...repo, getPull: async () => null }) }, 404],
    ];
    for (const [over, status] of cases) {
      expect((await get(over)).status).toBe(status);
      expect((await post({ revisionId }, over)).status).toBe(status);
    }
    // The three 404s are the same answer, so it can't be used to find private repositories.
    const bodies = await Promise.all(cases.slice(2).map(async ([over]) => (await get(over)).text()));
    expect(new Set(bodies).size).toBe(1);
    expect(store.signoffs).toHaveLength(0);
  });

  it("AC-153: another site can't sign with the person's session, and bad input is refused", async () => {
    await decide();
    const { revisionId } = await view();
    for (const headers of [{}, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }]) {
      expect((await post({ revisionId }, {}, headers as Record<string, string>)).status).toBe(403);
    }
    for (const body of [null, {}, { revisionId: "1" }, { revisionId: 1.5 }]) expect((await post(body)).status).toBe(400);
    const signer = vi.fn(deps.signer);
    for (const bad of [{ owner: ".." }, { repo: "a/b" }, { repo: "a%2Fb" }, { number: "0" }, { number: "7x" }]) {
      expect((await handleSignoff(new Request("https://app.example/x"), { ...params, ...bad }, { ...deps, signer })).status).toBe(404);
    }
    expect(signer).not.toHaveBeenCalled();
    expect(store.signoffs).toHaveLength(0);
  });

  it.each([null, "failure"])("AC-154: can't sign before the evidence passes (CI %s)", async (c) => {
    conclusion = c;
    await decide();
    const seen = await view();
    expect(seen.state).toBe("waiting");
    expect(seen.reasons.join()).toContain("verify");
    expect((await post({ revisionId: seen.revisionId })).status).toBe(409);
    expect(store.signoffs).toHaveLength(0);
  });

  it("AC-155: a push, a moved base or changed rules after the page loaded refuses the sign-off", async () => {
    await decide();
    const { revisionId } = await view();
    const before = pull;
    for (const change of [{ headSha: "c".repeat(40) }, { baseSha: "d".repeat(40) }, { repoPolicy: parseRepoPolicy(`${POLICY}\nscans: {risky_patterns: block}`) }]) {
      pull = { ...before, ...change };
      expect((await view()).state).toBe("updating"); // the ledger hasn't caught up
      expect((await post({ revisionId })).status).toBe(409);
    }
    pull = { ...before, headSha: "c".repeat(40) };
    await decide(); // caught up: a new revision, and the old one can't be signed
    expect((await view()).revisionId).not.toBe(revisionId);
    expect((await post({ revisionId })).status).toBe(409);
    expect(store.signoffs).toHaveLength(0);
  });

  it("AC-156: evidence that changes between the check and the write refuses the sign-off", async () => {
    await decide();
    const { revisionId } = await view();
    const read = store.snapshot.bind(store);
    vi.spyOn(store, "snapshot").mockImplementationOnce(async (id) => {
      const snap = await read(id);
      await store.recordCiRun(id, { source: "verify", producerAppId: CI, checkRunId: 2, status: "running" }); // a re-run starts right after our read
      return snap;
    });
    const res = await post({ revisionId });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "changed", view: { state: "waiting", reasons: [expect.stringContaining("verify")] } });
    expect(store.signoffs).toHaveLength(0);
  });

  it("AC-157: says when a sign-off isn't needed or possible", async () => {
    pull.repoPolicy = parseRepoPolicy(null);
    await decide();
    expect((await view()).state).toBe("not_required");
    pull.repoPolicy = parseRepoPolicy("version: 2");
    expect(await view()).toMatchObject({ state: "waiting", revisionId: null });
    pull = { ...pull, isFork: true };
    expect((await view()).state).toBe("waiting");
    pull = { ...pull, state: "closed" };
    expect((await view()).state).toBe("closed");
  });

  it("AC-158: a sign-off is kept if publishing fails, and a failing check is a 502 without details", async () => {
    await decide();
    const { revisionId } = await view();
    const down = async () => { throw new Error("GitHub 500 secret detail"); };
    const res = await get({ repo: down });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("secret detail");
    expect(await (await post({ revisionId }, { reconcile: down })).json()).toMatchObject({ signed: true, published: false });
    expect(store.signoffs).toHaveLength(1);
  });

  it("AC-158: a saved sign-off is reported as saved even if the refresh after it fails", async () => {
    await decide();
    const { revisionId } = await view();
    const repo = (await deps.repo("acme", "demo"))!;
    const getPull = vi.fn(repo.getPull).mockResolvedValueOnce(pull).mockRejectedValueOnce(new Error("GitHub 500"));
    const res = await post({ revisionId }, { repo: async () => ({ ...repo, getPull }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ signed: true, view: { state: "updating", revisionId: null } });
    expect(store.signoffs).toHaveLength(1);
  });

  it("AC-164: opening the page of a PR the ledger is behind on catches it up", async () => {
    const open = (over: Partial<SignoffDeps> = {}, site = "same-origin") =>
      handleSignoff(new Request("https://app.example/x", { headers: { "sec-fetch-site": site } }), params, { ...deps, ...over });
    await decide();
    const old = await view();
    pull = { ...pull, repoPolicy: parseRepoPolicy(`${POLICY}\nscans: {risky_patterns: block}`) };

    // Not for another site's request, and not for someone who can't write.
    expect(await (await open({}, "cross-site")).json()).toMatchObject({ state: "updating" });
    expect((await open({ signer: async () => ({ userId: "u2", githubUserId: 2002 }) })).status).toBe(404);
    expect(deps.reconcile).not.toHaveBeenCalled();
    // A failure is still an answer, and the next refresh tries again.
    expect(await (await open({ reconcile: async () => { throw new Error("GitHub 500"); } })).json()).toMatchObject({ state: "updating", revisionId: null });

    const caught = (await (await open()).json()) as SignoffView;
    expect(deps.reconcile).toHaveBeenCalledExactlyOnceWith({ ...ref, prNumber: 7 }, 8_000);
    expect(caught.state).not.toBe("updating");
    expect(caught.revisionId).not.toBe(old.revisionId);
    // Up to date now, so looking again does nothing.
    await open();
    expect(deps.reconcile).toHaveBeenCalledTimes(1);
    expect(store.signoffs).toHaveLength(0);
  });

  const openPage = (over: Partial<SignoffDeps> = {}) =>
    handleSignoff(new Request("https://app.example/x", { headers: { "sec-fetch-site": "same-origin" } }), params, { ...deps, ...over });

  it("AC-164: shows the new state when someone else caught up at the same moment", async () => {
    await decide();
    pull = { ...pull, headSha: "c".repeat(40) };
    // The webhook holds the job, so our run doesn't finish it, but the ledger has moved on.
    const busy = async () => { await decide(); throw new Error("reconcile job 1 is still queued"); };
    expect((await (await openPage({ reconcile: busy })).json()).state).toBe("ready");
  });

  it("AC-164: a broken .limpid.yml is recorded, so an old pass doesn't stay on GitHub", async () => {
    await decide();
    pull = { ...pull, repoPolicy: parseRepoPolicy("version: 1\nnope: true") };
    for (let i = 0; i < 2; i++) expect(await (await openPage()).json()).toMatchObject({ state: "waiting", revisionId: null });
    expect(deps.reconcile).toHaveBeenCalledTimes(1);
    expect(store.decisions.at(-1)!.decision).toBe("fail");
  });

  it("AC-164: a PR the ledger never recorded is recorded, under GitHub's spelling of the name", async () => {
    expect(await (await openPage()).json()).toMatchObject({ state: "updating" }); // no name: only in tests
    expect(deps.reconcile).not.toHaveBeenCalled();
    pull = { ...pull, baseRepoName: "Acme/Demo" };
    expect((await (await openPage()).json()).state).toBe("ready");
    expect(deps.reconcile).toHaveBeenCalledExactlyOnceWith({ ...ref, owner: "Acme", repo: "Demo", prNumber: 7 }, 8_000);
  });

  it("AC-165: refreshing doesn't hurry a job that is waiting to retry", async () => {
    await decide();
    pull = { ...pull, headSha: "c".repeat(40) };
    const id = await store.enqueueReconcile({ ...ref, prNumber: 7 });
    const [job] = await store.takeDue(new Date(), new Date(Date.now() + 60_000), 1, [id]);
    await store.finishJob(job, 1, { retryAt: new Date(Date.now() + 10_000), error: "GitHub 502" });
    expect((await (await openPage()).json()).state).toBe("updating");
    expect(deps.reconcile).not.toHaveBeenCalled();
    vi.useFakeTimers({ now: Date.now() + 11_000 });
    try {
      expect((await (await openPage()).json()).state).toBe("ready");
    } finally {
      vi.useRealTimers();
    }
  });
});
