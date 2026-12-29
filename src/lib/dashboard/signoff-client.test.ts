import { describe, expect, it, vi } from "vitest";
import { loadSignoff, SignoffLoadGuard, signoffUrl, submitSignoff, type SignoffLoadResult, type SignoffView } from "./signoff-client";

const readyView: SignoffView = {
  state: "ready",
  reasons: [],
  revisionId: 42,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  signoffs: [],
  login: "octo",
};

const signedView: SignoffView = {
  ...readyView,
  state: "signed",
  signoffs: [{ githubLogin: "octo", signedAt: "2026-12-28T00:00:00Z" }],
};

describe("signoff-client (T-013 screens)", () => {
  it("encodes owner, repo, and pull number in the same-origin API path", () => {
    expect(signoffUrl("acme", "demo", "7")).toBe("/api/repos/acme/demo/pulls/7/signoff");
    expect(signoffUrl("a/b", "c d", "1")).toBe("/api/repos/a%2Fb/c%20d/pulls/1/signoff");
  });

  it("loadSignoff handles 200 and every contract error status", async () => {
    const okFetch = vi.fn(async () => Response.json(readyView, { status: 200 }));
    expect(await loadSignoff("acme", "demo", "7", okFetch as unknown as typeof fetch)).toEqual({
      kind: "ok",
      view: readyView,
    });
    expect(okFetch).toHaveBeenCalledWith(
      "/api/repos/acme/demo/pulls/7/signoff",
      expect.objectContaining({ method: "GET", credentials: "same-origin", cache: "no-store" }),
    );

    expect(
      await loadSignoff("acme", "demo", "7", (async () => Response.json({ error: "signed_out" }, { status: 401 })) as unknown as typeof fetch),
    ).toEqual({ kind: "signed_out" });

    expect(
      await loadSignoff(
        "acme",
        "demo",
        "7",
        (async () => Response.json({ error: "no_github_account", message: "Sign in with GitHub to sign off." }, { status: 403 })) as unknown as typeof fetch,
      ),
    ).toEqual({ kind: "no_github_account", message: "Sign in with GitHub to sign off." });

    expect(
      await loadSignoff(
        "acme",
        "demo",
        "7",
        (async () => Response.json({ error: "not_found", message: "Not available" }, { status: 404 })) as unknown as typeof fetch,
      ),
    ).toEqual({ kind: "not_found", message: "Not available" });

    expect(
      await loadSignoff(
        "acme",
        "demo",
        "7",
        (async () => Response.json({ error: "unavailable", message: "Try later" }, { status: 502 })) as unknown as typeof fetch,
      ),
    ).toEqual({ kind: "unavailable", message: "Try later" });

    expect(
      await loadSignoff("acme", "demo", "7", (async () => { throw new Error("network down"); }) as unknown as typeof fetch),
    ).toMatchObject({ kind: "unavailable" });
  });

  it("submitSignoff posts the exact revisionId once and handles published true/false", async () => {
    const postTrue = vi.fn(async () => Response.json({ signed: true, published: true, view: signedView }, { status: 200 }));
    expect(await submitSignoff("acme", "demo", "7", 42, postTrue as unknown as typeof fetch)).toEqual({
      kind: "signed",
      published: true,
      view: signedView,
    });
    expect(postTrue).toHaveBeenCalledTimes(1);
    expect(postTrue).toHaveBeenCalledWith(
      "/api/repos/acme/demo/pulls/7/signoff",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ revisionId: 42 }),
      }),
    );

    const postDelayed = vi.fn(async () => Response.json({ signed: true, published: false, view: signedView }, { status: 200 }));
    expect(await submitSignoff("acme", "demo", "7", 42, postDelayed as unknown as typeof fetch)).toEqual({
      kind: "signed",
      published: false,
      view: signedView,
    });
    expect(postDelayed).toHaveBeenCalledTimes(1);
  });

  it("submitSignoff handles 409 changed/not_ready with fresh view and never auto-retries on error", async () => {
    const waitingView: SignoffView = { ...readyView, state: "waiting", revisionId: 43, reasons: ["CI check verify is running."] };

    const changedFetch = vi.fn(async () =>
      Response.json({ error: "changed", message: "The PR changed.", view: waitingView }, { status: 409 }),
    );
    expect(await submitSignoff("acme", "demo", "7", 42, changedFetch as unknown as typeof fetch)).toEqual({
      kind: "changed",
      message: "The PR changed.",
      view: waitingView,
    });
    expect(changedFetch).toHaveBeenCalledTimes(1);

    const notReadyFetch = vi.fn(async () =>
      Response.json({ error: "not_ready", view: waitingView }, { status: 409 }),
    );
    expect(await submitSignoff("acme", "demo", "7", 42, notReadyFetch as unknown as typeof fetch)).toMatchObject({
      kind: "not_ready",
      view: waitingView,
    });
    expect(notReadyFetch).toHaveBeenCalledTimes(1);

    const crossSiteFetch = vi.fn(async () => Response.json({ error: "cross_site" }, { status: 403 }));
    expect(await submitSignoff("acme", "demo", "7", 42, crossSiteFetch as unknown as typeof fetch)).toMatchObject({
      kind: "cross_site",
    });
    expect(crossSiteFetch).toHaveBeenCalledTimes(1);

    const netFailFetch = vi.fn(async () => { throw new Error("offline"); });
    expect(await submitSignoff("acme", "demo", "7", 42, netFailFetch as unknown as typeof fetch)).toMatchObject({
      kind: "unavailable",
      message: expect.stringMatching(/may or may not have been saved/i),
    });
    expect(netFailFetch).toHaveBeenCalledTimes(1);

    const serverFailFetch = vi.fn(async () => Response.json({ error: "unavailable" }, { status: 502 }));
    expect(await submitSignoff("acme", "demo", "7", 42, serverFailFetch as unknown as typeof fetch)).toMatchObject({
      kind: "unavailable",
      message: expect.stringMatching(/may or may not have been saved/i),
    });
    expect(serverFailFetch).toHaveBeenCalledTimes(1);
  });

  it("SignoffLoadGuard aborts and ignores a slow load superseded by a sign-out, refresh, or sign-off", async () => {
    const guard = new SignoffLoadGuard();
    const applied: SignoffLoadResult[] = [];

    // 1. Slow initial load starts, then sign-out triggers a newer load that finishes first with 401.
    let resolveSlow!: (r: Response) => void;
    const slowFetch = vi.fn(
      () => new Promise<Response>((resolve) => { resolveSlow = resolve; }),
    );
    const first = guard.start();
    const firstLoad = loadSignoff("acme", "demo", "7", slowFetch as unknown as typeof fetch, first.signal).then((res) => {
      if (first.isCurrent()) applied.push(res);
    });
    expect(slowFetch).toHaveBeenCalledWith(
      "/api/repos/acme/demo/pulls/7/signoff",
      expect.objectContaining({ signal: first.signal }),
    );

    const afterSignOut = guard.start();
    expect(first.signal.aborted).toBe(true);
    expect(first.isCurrent()).toBe(false);
    expect(afterSignOut.isCurrent()).toBe(true);

    const signedOutFetch = vi.fn(async () => Response.json({ error: "signed_out" }, { status: 401 }));
    const secondRes = await loadSignoff("acme", "demo", "7", signedOutFetch as unknown as typeof fetch, afterSignOut.signal);
    if (afterSignOut.isCurrent()) applied.push(secondRes);

    // Even if the earlier fetch ignores AbortSignal and resolves late with 200, it must not overwrite signed_out.
    resolveSlow(Response.json(readyView, { status: 200 }));
    await firstLoad;
    expect(applied).toEqual([{ kind: "signed_out" }]);

    // 2. Starting a sign-off POST cancels any in-flight load and detects if a sign-out happens while POST runs.
    const refresh = guard.start();
    const postGen = guard.cancel();
    expect(refresh.signal.aborted).toBe(true);
    expect(refresh.isCurrent()).toBe(false);
    expect(guard.isGeneration(postGen)).toBe(true);

    // If sign-out starts a new load while POST is in flight, postGen is no longer current.
    guard.start();
    expect(guard.isGeneration(postGen)).toBe(false);
  });
});
