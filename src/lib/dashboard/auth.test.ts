import { describe, expect, it } from "vitest";
import {
  authConfig,
  authErrorMessage,
  consumeReturnPath,
  RETURN_TO_STORAGE_KEY,
  RETURN_TO_TTL_MS,
  safeReturnPath,
  saveReturnPath,
  sessionUserLabel,
  type ReturnStorage,
} from "./auth";

function memoryStorage(): ReturnStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

describe("auth helpers (T-013 screens)", () => {
  it("safeReturnPath allows only same-origin relative paths", () => {
    expect(safeReturnPath("/pr/acme/demo/7")).toBe("/pr/acme/demo/7");
    expect(safeReturnPath("/install?from=nav#step-2")).toBe("/install?from=nav#step-2");
    expect(safeReturnPath("  /pr/a/b/1  ")).toBe("/pr/a/b/1");

    for (const bad of [
      null,
      undefined,
      "",
      "https://evil.example/pr/a/b/1",
      "//evil.example/pr/a/b/1",
      "/\\evil.example",
      "javascript:alert(1)",
      "/pr/a/b/1\r\nSet-Cookie: x=1",
      "pr/a/b/1",
    ]) {
      expect(safeReturnPath(bad)).toBe("/");
    }
  });

  it("authConfig returns null when either public backend variable is unset", () => {
    expect(authConfig({})).toBeNull();
    expect(authConfig({ AMPLIFY_BACKEND_URL: "https://backend.example" })).toBeNull();
    expect(authConfig({ AMPLIFY_BACKEND_PUBLISHABLE_KEY: "hpk_v1.test" })).toBeNull();
    expect(authConfig({ AMPLIFY_BACKEND_URL: "  ", AMPLIFY_BACKEND_PUBLISHABLE_KEY: "hpk_v1.test" })).toBeNull();
    expect(
      authConfig({
        AMPLIFY_BACKEND_URL: "https://backend.example",
        AMPLIFY_BACKEND_PUBLISHABLE_KEY: "hpk_v1.test",
      }),
    ).toEqual({ url: "https://backend.example", publishableKey: "hpk_v1.test" });
  });

  it("authErrorMessage maps known errors to plain English", () => {
    expect(authErrorMessage({ status: 0, message: "Failed to fetch" })).toMatch(/reach/i);
    expect(authErrorMessage({ code: "PROVIDER_NOT_FOUND" })).toMatch(/GitHub sign-in is not enabled/i);
    expect(authErrorMessage({ code: "INVALID_ORIGIN" })).toMatch(/not allowed/i);
    expect(authErrorMessage(null)).toMatch(/try again/i);
  });

  it("sessionUserLabel prefers name, then email, then fallback", () => {
    expect(sessionUserLabel({ id: "u1", name: "Octo", email: "o@example.com" })).toBe("Octo");
    expect(sessionUserLabel({ id: "u1", name: " ", email: "o@example.com" })).toBe("o@example.com");
    expect(sessionUserLabel({ id: "u1" })).toBe("Signed in");
  });

  it("consumeReturnPath clears the saved path on any page and expires after 10 minutes", () => {
    const clock = 1_000_000;
    const storage = memoryStorage();

    // Sign in from /pr/acme/demo/7, land directly on /pr/acme/demo/7: clears key so Dashboard stays on /.
    saveReturnPath(storage, "/pr/acme/demo/7", () => clock);
    expect(consumeReturnPath(storage, "/pr/acme/demo/7", () => clock + 1_000)).toBeNull();
    expect(storage.getItem(RETURN_TO_STORAGE_KEY)).toBeNull();
    expect(consumeReturnPath(storage, "/", () => clock + 2_000)).toBeNull();

    // Land on / within 10 minutes: returns the saved path and clears the key.
    saveReturnPath(storage, "/pr/acme/demo/7", () => clock);
    expect(consumeReturnPath(storage, "/", () => clock + RETURN_TO_TTL_MS)).toBe("/pr/acme/demo/7");
    expect(storage.getItem(RETURN_TO_STORAGE_KEY)).toBeNull();

    // Cancelled sign-in left behind past 10 minutes: ignored and cleared.
    saveReturnPath(storage, "/pr/acme/demo/7", () => clock);
    expect(consumeReturnPath(storage, "/", () => clock + RETURN_TO_TTL_MS + 1)).toBeNull();
    expect(storage.getItem(RETURN_TO_STORAGE_KEY)).toBeNull();

    // Malformed or external entry is ignored and cleared.
    storage.setItem(RETURN_TO_STORAGE_KEY, JSON.stringify({ path: "https://evil.example", savedAt: clock }));
    expect(consumeReturnPath(storage, "/", () => clock)).toBeNull();
    expect(storage.getItem(RETURN_TO_STORAGE_KEY)).toBeNull();
  });
});
