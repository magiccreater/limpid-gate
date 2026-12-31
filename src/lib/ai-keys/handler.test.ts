import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminLogin } from "../github/app";
import { MemoryLedgerStore } from "../ledger/store";
import { handleAiKeys, type AiKeysDeps } from "./handler";
import { sealKey, unsealKey } from "./vault";

const NEMOTRON = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";
const QWEN = "groq/qwen/qwen3.8-27b";
const master = randomBytes(32);
const repo = { githubInstallationId: 42, githubRepoId: 99 };
const KEY = ["own", "secret", "Zq8", "0123456789abcdef"].join("-");
const [ADMIN, WRITER] = [1001, 2002];

let store: MemoryLedgerStore;
let deps: AiKeysDeps;
let logged: string[];
let seen: string[];

/** Every reply's text is kept, so each test ends by checking that none of them carried a key. */
async function call(method: string, body?: unknown, over: Partial<AiKeysDeps> = {}, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }, params = { owner: "acme", repo: "demo" }) {
  const res = await handleAiKeys(new Request("https://app.example/x", { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }), params, () => ({ ...deps, ...over }));
  const text = await res.text();
  seen.push(text, JSON.stringify([...res.headers]));
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  return { status: res.status, body: JSON.parse(text) };
}
const save = (service = "Groq", key: unknown = KEY, over: Partial<AiKeysDeps> = {}) => call("PUT", { service, key }, over);

beforeEach(() => {
  store = new MemoryLedgerStore();
  logged = [];
  seen = [];
  for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
  deps = {
    store,
    modelIds: [NEMOTRON, QWEN],
    operators: new Set([7]),
    masterKey: master,
    signer: async () => ({ userId: "u1", githubUserId: ADMIN }),
    repo: async () => ({ ...repo, isAdmin: async (id) => id === ADMIN }),
  };
});
afterEach(() => {
  // AC-297, for every request made in this file.
  for (const text of [...seen, ...logged]) for (let i = 0; i + 8 <= KEY.length; i++) expect(text).not.toContain(KEY.slice(i, i + 8));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("managing AI keys (T-029)", () => {
  it("AC-296: an admin sees what is needed, saves, replaces and deletes", async () => {
    const empty = { mode: "own", canSave: true, blocked: null, services: ["OpenRouter", "Groq"].map((service) => ({ service, savedAt: null, needed: true, usable: false })) };
    expect(await call("GET")).toEqual({ status: 200, body: empty });
    store.clock = () => new Date("2026-12-31T01:00:00Z");
    expect(await save("Groq", ` ${KEY}\n`)).toEqual({ status: 200, body: { ...empty, services: [empty.services[0], { service: "Groq", savedAt: "2026-12-31T01:00:00.000Z", needed: true, usable: true }] } });
    const [row] = await store.aiKeys(repo);
    expect(row.sealed).not.toContain(KEY);
    expect(unsealKey(master, repo, "Groq", row.sealed)).toBe(KEY); // trimmed
    store.clock = () => new Date("2026-12-31T02:00:00Z");
    expect((await save()).body.services[1].savedAt).toBe("2026-12-31T02:00:00.000Z");
    expect(await store.aiKeys(repo)).toHaveLength(1);
    expect(await call("DELETE", { service: "Groq" })).toEqual({ status: 200, body: empty });
    expect(store.keys.size).toBe(0);
    expect((await call("DELETE", { service: "Groq" })).status).toBe(200);
  });

  it("AC-296: signed out, no GitHub account, a writer, not installed: refused the same way for every method, and nothing changes", async () => {
    await save();
    const before = JSON.stringify([...store.keys]);
    const cases: [Partial<AiKeysDeps>, number][] = [
      [{ signer: async () => null }, 401],
      [{ signer: async () => ({ userId: "u1", githubUserId: null }) }, 403],
      [{ signer: async () => ({ userId: "u2", githubUserId: WRITER }) }, 404],
      [{ repo: async () => null }, 404],
    ];
    const refusals = new Set<string>();
    for (const [over, status] of cases) {
      for (const res of [await call("GET", undefined, over), await save("Groq", `${KEY}x`, over), await call("DELETE", { service: "Groq" }, over)]) {
        expect(res.status).toBe(status);
        expect(res.body.error).toEqual({ 401: "signed_out", 403: "no_github_account", 404: "not_found" }[status]);
        if (status === 404) refusals.add(JSON.stringify(res.body));
      }
    }
    expect(refusals.size).toBe(1);
    // Losing admin on GitHub is enough: it's asked on every request.
    expect((await call("GET", undefined, { repo: async () => ({ ...repo, isAdmin: async () => false }) })).status).toBe(404);
    expect(JSON.stringify([...store.keys])).toBe(before);
  });

  it.each([
    ["admin", ADMIN, "octo"], ["write", ADMIN, null], ["read", ADMIN, null], ["none", ADMIN, null],
    ["admin", 9999, null], // the login now belongs to someone else
  ])("AC-296: GitHub's %s permission for account %i gives %s", async (permission, id, expected) => {
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/permission") ? { permission, user: { id } } : { login: "octo" }));
    expect(await adminLogin("t", "acme", "demo", ADMIN)).toBe(expected);
  });

  it("AC-296: another site can't save or delete with the person's session", async () => {
    await save();
    const signer = vi.fn(deps.signer);
    for (const headers of [{}, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }] as Record<string, string>[]) {
      expect(await call("PUT", { service: "OpenRouter", key: KEY }, { signer }, headers)).toEqual({ status: 403, body: { error: "cross_site" } });
      expect(await call("DELETE", { service: "Groq" }, { signer }, headers)).toEqual({ status: 403, body: { error: "cross_site" } });
    }
    expect(signer).not.toHaveBeenCalled();
    expect((await store.aiKeys(repo)).map((k) => k.service)).toEqual(["Groq"]);
  });

  it("AC-297: a bad key or service is refused without repeating it", async () => {
    for (const key of [null, 5, "", KEY.slice(0, 19), `${KEY} ${KEY}`, `${KEY}\n${KEY}`, `${KEY}é`, `${KEY}\u0000`, KEY.repeat(20)]) expect(await save("Groq", key)).toMatchObject({ status: 400, body: { error: "bad_request", message: expect.any(String) } });
    expect((await call("PUT", { service: "Groq" })).status).toBe(400);
    for (const service of ["groq", "Bedrock", KEY, null]) expect((await save(service as string)).status).toBe(400);
    expect((await call("PUT", `{"service":"Groq","key":"${KEY}`)).status).toBe(400); // not JSON
    expect((await save("OpenRouter", KEY, { modelIds: [QWEN] })).status).toBe(400); // no reviewer uses it
    expect((await call("GET", undefined, {}, {}, { owner: "..", repo: "demo" })).status).toBe(404);
    expect(store.keys.size).toBe(0);
    expect((await save("Groq", "k".repeat(300))).status).toBe(200);
  });

  it("the operator's repositories can't save keys", async () => {
    const over = { repo: async () => ({ ...repo, githubInstallationId: 7, isAdmin: async () => true }) };
    expect(await save("Groq", KEY, over)).toEqual({ status: 409, body: { error: "operator" } });
    expect((await call("GET", undefined, over)).body).toMatchObject({ mode: "operator", canSave: false, services: [{ savedAt: null }, { savedAt: null }] });
    expect(store.keys.size).toBe(0);

    // Saved before the installation was listed, with or without the master key that sealed it: shown, so it can be deleted.
    for (const masterKey of [master, randomBytes(32), null]) {
      const listed = { ...repo, githubInstallationId: 7 };
      await store.saveAiKey(listed, "Groq", sealKey(master, listed, "Groq", KEY));
      expect((await call("GET", undefined, { ...over, masterKey })).body.services[1].savedAt).toEqual(expect.any(String));
      expect(await call("DELETE", { service: "Groq" }, { ...over, masterKey })).toMatchObject({ status: 200, body: { mode: "operator", services: [{ savedAt: null }, { savedAt: null }] } });
      expect(store.keys.size).toBe(0);
    }
  });

  it("says when a Bedrock reviewer or backup means no key can help, and never to the operator", async () => {
    const NOVA = "apac.amazon.nova-pro-v1:0";
    const listed = { repo: async () => ({ ...repo, githubInstallationId: 7, isAdmin: async () => true }) };
    expect((await call("GET")).body.blocked).toBeNull();
    expect((await call("GET", undefined, { modelIds: [NEMOTRON, QWEN, NOVA] })).body).toMatchObject({ mode: "own", blocked: "bedrock" });
    expect((await call("GET", undefined, { modelIds: [NOVA] })).body).toMatchObject({ blocked: "bedrock", services: [] });
    expect((await call("GET", undefined, { ...listed, modelIds: [NOVA] })).body).toMatchObject({ mode: "operator", blocked: null });
  });

  it("without a master key nothing is saved, and what is there can still be seen and deleted", async () => {
    await save();
    const over = { masterKey: null };
    expect(await save("OpenRouter", KEY, over)).toMatchObject({ status: 503, body: { error: "not_configured" } });
    expect((await call("GET", undefined, over)).body).toMatchObject({ mode: "own", canSave: false, services: [{ savedAt: null }, { savedAt: expect.any(String) }] });
    expect((await call("DELETE", { service: "Groq" }, over)).status).toBe(200);
    expect(store.keys.size).toBe(0);
  });

  it("AC-294, AC-303: a value that doesn't open is shown as stored but unusable, and can be deleted", async () => {
    await store.saveAiKey(repo, "Groq", sealKey(randomBytes(32), repo, "Groq", KEY));
    expect((await call("GET")).body.services[1]).toEqual({ service: "Groq", savedAt: expect.any(String), needed: true, usable: false });
    expect((await call("DELETE", { service: "Groq" })).body.services[1]).toEqual({ service: "Groq", savedAt: null, needed: true, usable: false });
    expect(store.keys.size).toBe(0);
  });

  it("AC-303: a stored key the reviewers no longer need is listed until it is deleted, in every mode", async () => {
    const NOVA = "apac.amazon.nova-pro-v1:0";
    const views: [Partial<AiKeysDeps>, object][] = [
      [{ modelIds: [NEMOTRON] }, { mode: "own", blocked: null }],
      [{ modelIds: [NOVA] }, { mode: "own", blocked: "bedrock" }],
      [{ modelIds: [] }, { mode: "own", blocked: null }],
      [{ modelIds: [NEMOTRON], operators: new Set([42]) }, { mode: "operator" }],
    ];
    for (const [over, expected] of views) {
      await save();
      const { body } = await call("GET", undefined, over);
      expect(body).toMatchObject(expected);
      expect(body.services.find((s: { service: string }) => s.service === "Groq")).toEqual({ service: "Groq", savedAt: expect.any(String), needed: false, usable: true });
      const after = (await call("DELETE", { service: "Groq" }, over)).body.services;
      expect(after.map((s: { service: string }) => s.service)).not.toContain("Groq");
      expect(store.keys.size).toBe(0);
    }
  });

  it("AC-297: a failing database or a bad setting is a plain 502", async () => {
    vi.spyOn(store, "saveAiKey").mockRejectedValue(new Error("database is down"));
    expect(await save()).toEqual({ status: 502, body: { error: "unavailable", message: expect.not.stringContaining("database") } });
    const res = await handleAiKeys(new Request("https://app.example/x"), { owner: "acme", repo: "demo" }, () => { throw new Error("bad setting"); });
    expect(res.status).toBe(502);
  });
});
