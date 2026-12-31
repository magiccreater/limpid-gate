import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteKey, isRepoName, keysUrl, loadKeys, saveKey, type KeysView } from "./keys-client";

const KEY = ["test", "key", "0123456789abcdefghij"].join("-");
const view: KeysView = {
  mode: "own",
  canSave: true,
  blocked: null,
  services: [
    { service: "OpenRouter", savedAt: "2026-12-31T01:02:03Z", needed: true, usable: true },
    { service: "Groq", savedAt: null, needed: true, usable: false },
  ],
};

type Call = [string, RequestInit];
function answering(status: number, body: unknown) {
  const mock = vi.fn(async (...call: Call) => (void call, Response.json(body, { status })));
  return { mock, fetcher: mock as unknown as typeof fetch };
}
const offline = (async () => {
  throw new Error(`could not send ${KEY}`);
}) as unknown as typeof fetch;

afterEach(() => vi.restoreAllMocks());

describe("keys-client (T-029)", () => {
  it("builds an encoded same-origin path and knows GitHub's names", () => {
    expect(keysUrl("acme", "demo")).toBe("/api/repos/acme/demo/ai-keys");
    expect(keysUrl("a/b", "c d")).toBe("/api/repos/a%2Fb/c%20d/ai-keys");
    for (const ok of ["acme", "a-b_c.d", ".github"]) expect(isRepoName(ok)).toBe(true);
    for (const bad of ["", ".", "..", "a/b", "a b", "a%2Fb", "x".repeat(101)]) expect(isRepoName(bad)).toBe(false);
  });

  it("loads the view and maps every error in the contract", async () => {
    const ok = answering(200, view);
    expect(await loadKeys("acme", "demo", ok.fetcher)).toEqual({ kind: "ok", view });
    expect(ok.mock).toHaveBeenCalledWith(
      "/api/repos/acme/demo/ai-keys",
      expect.objectContaining({ method: "GET", credentials: "same-origin", cache: "no-store" }),
    );
    const cases: [number, unknown, string][] = [
      [401, { error: "signed_out" }, "signed_out"],
      [403, { error: "no_github_account" }, "no_github_account"],
      [404, { error: "not_found" }, "not_found"],
      [503, { error: "not_configured" }, "not_configured"],
      [503, "<html>", "unavailable"],
      [502, { error: "unavailable" }, "unavailable"],
      [500, null, "unavailable"],
    ];
    for (const [status, body, kind] of cases) {
      expect(await loadKeys("acme", "demo", answering(status, body).fetcher), `${status}`).toEqual({ kind });
    }
    expect(await loadKeys("acme", "demo", offline)).toEqual({ kind: "unavailable" });
  });

  it("refuses a malformed view and drops fields it doesn't know", async () => {
    for (const bad of [null, {}, { ...view, mode: "other" }, { ...view, canSave: "yes" }, { ...view, blocked: "other" }, { ...view, services: [{ ...view.services[1], service: "Other" }] }, { ...view, services: [null] }, { ...view, services: [{ service: "Groq", needed: true, usable: true }] }, { ...view, services: [{ service: "Groq", savedAt: null, usable: false }] }, { ...view, services: [{ ...view.services[1], usable: "no" }] }]) {
      expect(await loadKeys("acme", "demo", answering(200, bad).fetcher)).toEqual({ kind: "unavailable" });
    }
    const leaky = { ...view, key: KEY, services: view.services.map((s) => ({ ...s, key: KEY })) };
    expect(await loadKeys("acme", "demo", answering(200, leaky).fetcher)).toEqual({ kind: "ok", view });
  });

  it("AC-298: the field is already empty when the key is sent, and stays empty whatever the answer", async () => {
    const statuses: [number, unknown, string][] = [
      [200, view, "ok"],
      [400, { error: "bad_request", message: KEY }, "invalid_key"],
      [401, { error: "signed_out" }, "signed_out"],
      [403, { error: "cross_site" }, "cross_site"],
      [403, { error: "no_github_account" }, "no_github_account"],
      [404, { error: "not_found" }, "not_found"],
      [409, { error: "operator" }, "operator"],
      [502, { error: "unavailable", message: KEY }, "unavailable"],
      [503, { error: "not_configured" }, "not_configured"],
    ];
    for (const [status, body, kind] of statuses) {
      const field = { value: `  ${KEY}\n` };
      let atSend: string | undefined;
      const mock = vi.fn(async (...call: Call) => (void call, (atSend = field.value), Response.json(body, { status })));
      const result = await saveKey("acme", "demo", "OpenRouter", field, mock as unknown as typeof fetch);
      expect(result.kind).toBe(kind);
      expect(atSend).toBe("");
      expect(field.value).toBe("");
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(mock).toHaveBeenCalledTimes(1);
      const [url, init] = mock.mock.calls[0];
      expect(url).toBe("/api/repos/acme/demo/ai-keys");
      expect(init).toMatchObject({ method: "PUT", headers: { "content-type": "application/json" } });
      expect(JSON.parse(init.body as string)).toEqual({ service: "OpenRouter", key: KEY });
    }
  });

  it("AC-298: a lost connection empties the field, isn't retried and logs nothing", async () => {
    const logs = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m));
    const field = { value: KEY };
    expect(await saveKey("acme", "demo", "Groq", field, offline)).toEqual({ kind: "unavailable" });
    expect(field.value).toBe("");
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("refuses a key that breaks the server's rule without sending it, and still empties the field", async () => {
    const { mock, fetcher } = answering(200, view);
    for (const bad of ["", "x".repeat(19), "x".repeat(301), `${KEY} ${KEY}`, `${KEY}é`, `${KEY}\n${KEY}`]) {
      const field = { value: bad };
      expect(await saveKey("acme", "demo", "Groq", field, fetcher)).toEqual({ kind: "invalid_key" });
      expect(field.value).toBe("");
    }
    expect(mock).not.toHaveBeenCalled();
    for (const good of ["x".repeat(20), "~".repeat(300)]) {
      expect(await saveKey("acme", "demo", "Groq", { value: good }, fetcher)).toEqual({ kind: "ok", view });
    }
  });

  it("deletes one service's key", async () => {
    const { mock, fetcher } = answering(200, view);
    expect(await deleteKey("acme", "demo", "Groq", fetcher)).toEqual({ kind: "ok", view });
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe("/api/repos/acme/demo/ai-keys");
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(init.body as string)).toEqual({ service: "Groq" });
  });
});
