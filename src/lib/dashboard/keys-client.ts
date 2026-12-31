/**
 * Browser side of `/api/repos/{owner}/{repo}/ai-keys` (T-029).
 *
 * A key exists here only between the password field and one PUT body. Every message is written here
 * rather than taken from a reply, so nothing a server or proxy sends back can put a key on the screen.
 */
export type KeyService = "OpenRouter" | "Groq";

export interface KeysView {
  /** operator: the operator's own keys review this repository, so it can't save any. */
  mode: "own" | "operator";
  canSave: boolean;
  /** bedrock: a configured reviewer runs on Bedrock, so no key makes this repository reviewable. */
  blocked: "bedrock" | null;
  /** What the reviewers need, plus any other stored key. */
  services: {
    service: KeyService;
    savedAt: string | null;
    needed: boolean;
    /** False when nothing is stored, or the stored key can't be opened. */
    usable: boolean;
  }[];
}

export type KeysLoadResult =
  | { kind: "ok"; view: KeysView }
  | { kind: "signed_out" }
  | { kind: "no_github_account" }
  | { kind: "not_found" }
  | { kind: "not_configured" }
  | { kind: "unavailable" };

export type KeysChangeResult = KeysLoadResult | { kind: "invalid_key" } | { kind: "operator" } | { kind: "cross_site" };

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** GitHub's characters for an owner or repository name; anything else gets the not-found page. */
export function isRepoName(value: string): boolean {
  return NAME.test(value) && !/^\.+$/.test(value);
}

export function keysUrl(owner: string, repo: string): string {
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/ai-keys`;
}

/** Copies only the known fields, so an unexpected one never reaches the page. */
function readView(value: unknown): KeysView | null {
  const v = value as Partial<KeysView> | null;
  if (!v || (v.mode !== "own" && v.mode !== "operator") || typeof v.canSave !== "boolean" || (v.blocked !== null && v.blocked !== "bedrock") || !Array.isArray(v.services)) return null;
  const services: KeysView["services"] = [];
  for (const s of v.services as unknown[]) {
    const { service, savedAt, needed, usable } = (s ?? {}) as Record<string, unknown>;
    if ((service !== "OpenRouter" && service !== "Groq") || (savedAt !== null && typeof savedAt !== "string")) return null;
    if (typeof needed !== "boolean" || typeof usable !== "boolean") return null;
    services.push({ service, savedAt, needed, usable });
  }
  return { mode: v.mode, canSave: v.canSave, blocked: v.blocked, services };
}

async function request(owner: string, repo: string, init: RequestInit, fetcher: typeof fetch): Promise<KeysChangeResult> {
  let response: Response;
  try {
    response = await fetcher(keysUrl(owner, repo), { credentials: "same-origin", cache: "no-store", ...init });
  } catch {
    return { kind: "unavailable" };
  }
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  switch (response.status) {
    case 200: {
      const view = readView(body);
      return view ? { kind: "ok", view } : { kind: "unavailable" };
    }
    case 400:
      return { kind: "invalid_key" };
    case 401:
      return { kind: "signed_out" };
    case 403:
      return { kind: body?.error === "no_github_account" ? "no_github_account" : "cross_site" };
    case 404:
      return { kind: "not_found" };
    case 409:
      return { kind: "operator" };
    case 503:
      // A proxy can answer 503 too; only the app's own reply means there is no master key.
      return { kind: body?.error === "not_configured" ? "not_configured" : "unavailable" };
    default:
      return { kind: "unavailable" };
  }
}

export async function loadKeys(owner: string, repo: string, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<KeysLoadResult> {
  const result = await request(owner, repo, { method: "GET", ...(signal ? { signal } : {}) }, fetcher);
  return result.kind === "invalid_key" || result.kind === "operator" || result.kind === "cross_site" ? { kind: "unavailable" } : result;
}

const change = (method: "PUT" | "DELETE", body: { service: KeyService; key?: string }): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * Saves the key typed into `field`. The field is emptied before anything is sent, so it is empty whatever
 * the outcome. Sent once: after a lost reply the person checks what is saved instead.
 */
export async function saveKey(
  owner: string,
  repo: string,
  service: KeyService,
  field: { value: string },
  fetcher: typeof fetch = fetch,
): Promise<KeysChangeResult> {
  const key = field.value.trim();
  field.value = "";
  // The server's rule: 20 to 300 printable ASCII characters without spaces.
  if (!/^[\x21-\x7e]{20,300}$/.test(key)) return { kind: "invalid_key" };
  return request(owner, repo, change("PUT", { service, key }), fetcher);
}

export function deleteKey(owner: string, repo: string, service: KeyService, fetcher: typeof fetch = fetch): Promise<KeysChangeResult> {
  return request(owner, repo, change("DELETE", { service }), fetcher);
}
