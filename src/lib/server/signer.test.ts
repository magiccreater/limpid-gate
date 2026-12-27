import { describe, expect, it } from "vitest";
import { requestSigner } from "./signer";

const env = { AMPLIFY_BACKEND_URL: "https://backend.example", AMPLIFY_BACKEND_PUBLISHABLE_KEY: "pk" };
const COOKIE = "__Host-amplifygen3.session_token=tok.sig";
const user = { id: "u1", createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z", email: "a@example.com", emailVerified: true, name: "A" };

function backend(accounts: unknown, session: unknown = { user, session: { id: "s", userId: "u1", token: "tok", expiresAt: "2027-01-28T00:00:00Z", createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z" } }) {
  const calls: { path: string; headers: Headers }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ path: url.pathname, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)) });
    return Response.json(url.pathname.endsWith("/list-accounts") ? accounts : session);
  }) as typeof fetch;
  return { calls, fetcher };
}
const request = (cookie?: string) => new Request("https://app.example/x", { headers: cookie ? { cookie: `${cookie}; other=1` } : {} });

describe("requestSigner (T-013b)", () => {
  it("AC-159: returns the GitHub id the auth service holds, asking with the same session", async () => {
    const { calls, fetcher } = backend([{ providerId: "credential", accountId: "u1" }, { providerId: "github", accountId: "1001" }]);
    expect(await requestSigner(request(COOKIE), env, fetcher)).toEqual({ userId: "u1", githubUserId: 1001 });
    const last = calls.at(-1)!;
    expect(last.path).toBe("/auth/list-accounts");
    expect(last.headers.get("cookie")).toContain("tok.sig");
    expect(last.headers.get("cookie")).not.toContain("other=1");
    expect(last.headers.get("apikey")).toBe("pk");
  });

  it.each([
    ["no GitHub account", [{ providerId: "credential", accountId: "1001" }]],
    ["two GitHub accounts", [{ providerId: "github", accountId: "1" }, { providerId: "github", accountId: "2" }]],
    ["an id that isn't a number", [{ providerId: "github", accountId: "octo" }]],
  ])("AC-159: %s is not a GitHub identity", async (_name, accounts) => {
    expect(await requestSigner(request(COOKIE), env, backend(accounts).fetcher)).toEqual({ userId: "u1", githubUserId: null });
  });

  it("AC-159: no live session is signed out", async () => {
    expect(await requestSigner(request(), env, backend([], null).fetcher)).toBeNull();
    expect(await requestSigner(request(COOKIE), env, backend([], null).fetcher)).toBeNull();
  });
});
