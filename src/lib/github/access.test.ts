import { afterEach, describe, expect, it, vi } from "vitest";
import { findPull, writerLogin } from "./app";

const answer = (routes: Record<string, [number, unknown]>) =>
  vi.stubGlobal("fetch", async (url: string) => {
    const [status, body] = routes[new URL(url).pathname] ?? [404, {}];
    return Response.json(body, { status });
  });
const PERMISSION = "/repos/acme/demo/collaborators/octo/permission";
afterEach(() => vi.unstubAllGlobals());

describe("writerLogin (T-013b)", () => {
  it.each([
    ["admin", 1001, "octo"],
    ["write", 1001, "octo"],
    ["read", 1001, null],
    ["none", 1001, null],
    ["admin", 9999, null], // the login now belongs to someone else
  ])("AC-160: %s for account %i gives %s", async (permission, id, expected) => {
    answer({ "/user/1001": [200, { login: "octo" }], [PERMISSION]: [200, { permission, user: { id } }] });
    expect(await writerLogin("t", "acme", "demo", 1001)).toBe(expected);
  });

  it("AC-160: a 404 means no access; any other error isn't an answer", async () => {
    answer({});
    expect(await writerLogin("t", "acme", "demo", 1001)).toBeNull();
    expect(await findPull("t", "acme", "demo", 7)).toBeNull();
    answer({ "/user/1001": [200, { login: "octo" }], [PERMISSION]: [500, {}] });
    await expect(writerLogin("t", "acme", "demo", 1001)).rejects.toThrow(/500/);
  });
});
