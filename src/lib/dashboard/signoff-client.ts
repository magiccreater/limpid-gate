import type { SignoffState, SignoffView } from "../signoff/handler";

export type { SignoffState, SignoffView };

export type SignoffLoadResult =
  | { kind: "ok"; view: SignoffView }
  | { kind: "signed_out" }
  | { kind: "no_github_account"; message: string }
  | { kind: "not_found"; message: string }
  | { kind: "unavailable"; message: string };

export type SignoffSubmitResult =
  | { kind: "signed"; published: boolean; view: SignoffView }
  | { kind: "changed"; message: string; view: SignoffView }
  | { kind: "not_ready"; message: string; view: SignoffView }
  | { kind: "signed_out" }
  | { kind: "no_github_account"; message: string }
  | { kind: "cross_site"; message: string }
  | { kind: "not_found"; message: string }
  | { kind: "bad_request"; message: string }
  | { kind: "unavailable"; message: string };

/** Same rule as the sign-off API, so an address that can never work gets the not-found page. */
export function isPullNumber(value: string): boolean {
  return /^[1-9]\d{0,8}$/.test(value);
}

export function signoffUrl(owner: string, repo: string, number: string): string {
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${encodeURIComponent(number)}/signoff`;
}

function isSignoffView(value: unknown): value is SignoffView {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.state === "string" &&
    Array.isArray(v.reasons) &&
    (v.revisionId === null || typeof v.revisionId === "number") &&
    typeof v.headSha === "string" &&
    typeof v.baseSha === "string" &&
    Array.isArray(v.signoffs) &&
    typeof v.login === "string"
  );
}

const DEFAULT_UNAVAILABLE = "Couldn't check this pull request. Try again.";
const DEFAULT_SUBMIT_UNAVAILABLE = "Your sign-off may or may not have been saved. Refresh this page before trying again.";
const DEFAULT_NOT_FOUND = "No such pull request, Limpid Gate isn't installed there, or your GitHub account can't write to it.";

export interface LoadToken {
  signal: AbortSignal;
  isCurrent(): boolean;
}

/**
 * Coordinates in-flight GET /signoff loads so a slow earlier reply can never
 * overwrite a newer load, a sign-out, a sign-off reply, or an unmounted view.
 */
export class SignoffLoadGuard {
  private seq = 0;
  private controller: AbortController | null = null;

  /** Aborts any in-flight load and returns a token for the new one. */
  start(): LoadToken {
    this.cancel();
    const id = this.seq;
    const controller = new AbortController();
    this.controller = controller;
    return {
      signal: controller.signal,
      isCurrent: () => this.seq === id && !controller.signal.aborted,
    };
  }

  /**
   * Aborts any in-flight load and invalidates its reply (e.g. on sign-out,
   * sign-off, or unmount). Returns the new generation so a POST can detect if
   * a newer load or sign-out superseded it while in flight.
   */
  cancel(): number {
    this.seq += 1;
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
    return this.seq;
  }

  /** True if no newer load or cancellation happened since `generation`. */
  isGeneration(generation: number): boolean {
    return this.seq === generation;
  }
}

export async function loadSignoff(
  owner: string,
  repo: string,
  number: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SignoffLoadResult> {
  let response: Response;
  try {
    response = await fetcher(signoffUrl(owner, repo, number), {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
  } catch {
    return { kind: "unavailable", message: DEFAULT_UNAVAILABLE };
  }

  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status === 200 && isSignoffView(body)) {
    return { kind: "ok", view: body };
  }
  if (response.status === 401) {
    return { kind: "signed_out" };
  }
  if (response.status === 403 && body?.error === "no_github_account") {
    return { kind: "no_github_account", message: typeof body.message === "string" ? body.message : "Sign in with GitHub to sign off." };
  }
  if (response.status === 404) {
    return { kind: "not_found", message: typeof body?.message === "string" ? body.message : DEFAULT_NOT_FOUND };
  }
  return { kind: "unavailable", message: typeof body?.message === "string" ? body.message : DEFAULT_UNAVAILABLE };
}

/**
 * Submit a sign-off for the exact `revisionId` the person saw.
 * Never retries automatically: a 409 or network error must be shown to the user.
 */
export async function submitSignoff(
  owner: string,
  repo: string,
  number: string,
  revisionId: number,
  fetcher: typeof fetch = fetch,
): Promise<SignoffSubmitResult> {
  let response: Response;
  try {
    response = await fetcher(signoffUrl(owner, repo, number), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revisionId }),
    });
  } catch {
    return { kind: "unavailable", message: DEFAULT_SUBMIT_UNAVAILABLE };
  }

  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status === 200 && body?.signed === true && isSignoffView(body.view)) {
    return { kind: "signed", published: body.published !== false, view: body.view };
  }
  if (response.status === 409 && isSignoffView(body?.view)) {
    if (body.error === "changed") {
      return {
        kind: "changed",
        message: typeof body.message === "string" ? body.message : "This pull request changed since you opened it. Look again before signing.",
        view: body.view,
      };
    }
    return {
      kind: "not_ready",
      message: typeof body.message === "string" ? body.message : "This revision is not ready for sign-off.",
      view: body.view,
    };
  }
  if (response.status === 401) {
    return { kind: "signed_out" };
  }
  if (response.status === 403) {
    if (body?.error === "no_github_account") {
      return { kind: "no_github_account", message: typeof body.message === "string" ? body.message : "Sign in with GitHub to sign off." };
    }
    return { kind: "cross_site", message: "This request was blocked for safety. Reload this page and try again." };
  }
  if (response.status === 404) {
    return { kind: "not_found", message: typeof body?.message === "string" ? body.message : DEFAULT_NOT_FOUND };
  }
  if (response.status === 400) {
    return { kind: "bad_request", message: typeof body?.message === "string" ? body.message : "The revision could not be verified. Reload and try again." };
  }
  return { kind: "unavailable", message: DEFAULT_SUBMIT_UNAVAILABLE };
}
