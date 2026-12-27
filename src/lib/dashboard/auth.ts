import { createClient } from "@aws-amplifygen3/backend-client-js";

export const RETURN_TO_STORAGE_KEY = "limpid:auth:returnTo";
export const RETURN_TO_TTL_MS = 10 * 60_000;

export interface ReturnStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AuthEnvConfig {
  url: string;
  publishableKey: string;
}

export interface BrowserSessionUser {
  id: string;
  name?: string | null;
  email?: string | null;
}

/**
 * Only allow relative same-origin paths (e.g. `/pr/owner/repo/7`).
 * Rejects protocol-relative URLs (`//evil.test`), absolute URLs, backslashes, and control characters.
 */
export function safeReturnPath(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  if (trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed)) return "/";
  try {
    const parsed = new URL(trimmed, "https://limpid.local");
    if (parsed.origin !== "https://limpid.local") return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

/** Save a same-origin return path with a timestamp so stale/cancelled sign-ins expire after 10 minutes. */
export function saveReturnPath(storage: ReturnStorage, rawPath: string, now: () => number = Date.now): void {
  const path = safeReturnPath(rawPath);
  storage.setItem(RETURN_TO_STORAGE_KEY, JSON.stringify({ path, savedAt: now() }));
}

/**
 * Clear any saved return path as soon as a signed-in session is observed on any page.
 * Returns the saved path only when currently on `/` and the entry is within `RETURN_TO_TTL_MS`.
 */
export function consumeReturnPath(
  storage: ReturnStorage,
  currentPathname: string,
  now: () => number = Date.now,
): string | null {
  const raw = storage.getItem(RETURN_TO_STORAGE_KEY);
  storage.removeItem(RETURN_TO_STORAGE_KEY);
  if (!raw || currentPathname !== "/") return null;
  try {
    const parsed = JSON.parse(raw) as { path?: unknown; savedAt?: unknown };
    if (typeof parsed.path !== "string" || typeof parsed.savedAt !== "number" || !Number.isFinite(parsed.savedAt)) {
      return null;
    }
    const age = now() - parsed.savedAt;
    if (age < 0 || age > RETURN_TO_TTL_MS) return null;
    const next = safeReturnPath(parsed.path);
    return next === "/" ? null : next;
  } catch {
    return null;
  }
}

/** Read only the two public Amplify Gen 3 browser variables; null when auth isn't configured. */
export function authConfig(
  env: { AMPLIFY_BACKEND_URL?: string; AMPLIFY_BACKEND_PUBLISHABLE_KEY?: string } = {
    AMPLIFY_BACKEND_URL: process.env.AMPLIFY_BACKEND_URL,
    AMPLIFY_BACKEND_PUBLISHABLE_KEY: process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY,
  },
): AuthEnvConfig | null {
  const url = env.AMPLIFY_BACKEND_URL?.trim();
  const publishableKey = env.AMPLIFY_BACKEND_PUBLISHABLE_KEY?.trim();
  if (!url || !publishableKey) return null;
  return { url, publishableKey };
}

export function authErrorMessage(error: { code?: string; message?: string; status?: number } | null | undefined): string {
  if (!error) return "Could not complete sign-in. Try again.";
  if (error.status === 0) return "Can't reach the sign-in server right now. Try again.";
  if (error.code === "PROVIDER_NOT_FOUND") return "GitHub sign-in is not enabled on this backend yet.";
  if (error.code === "INVALID_ORIGIN" || error.code === "INVALID_REDIRECT_URI") {
    return "This site address is not allowed for sign-in on this backend.";
  }
  return "Could not complete sign-in. Try again.";
}

export function sessionUserLabel(user: BrowserSessionUser): string {
  const name = user.name?.trim();
  if (name) return name;
  const email = user.email?.trim();
  if (email) return email;
  return "Signed in";
}

let cachedClient: ReturnType<typeof createClient> | null = null;

/**
 * Browser-only Amplify Gen 3 client configured with `sessionStore: "cookie"` so
 * server routes (`createServerAuth`) see the session in both cookie and token modes.
 * Returns null on the server or when the backend URL/publishable key are unset.
 */
export function browserBackend(): ReturnType<typeof createClient> | null {
  if (typeof window === "undefined") return null;
  if (cachedClient) return cachedClient;
  const cfg = authConfig();
  if (!cfg) return null;
  cachedClient = createClient(cfg.url, cfg.publishableKey, { auth: { sessionStore: "cookie" } });
  return cachedClient;
}
