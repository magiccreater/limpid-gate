import { createSign } from "node:crypto";

const GITHUB_API = "https://api.github.com";

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** A short-lived JWT that authenticates as the GitHub App itself (RS256). */
export function createAppJwt(appId: string, privateKeyPem: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // Backdate 60 s for clock drift; GitHub allows at most 10 minutes.
  const payload = base64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 9 * 60, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKeyPem).toString("base64url")}`;
}

/**
 * A short error: method, path, status and GitHub's own `message` (clipped).
 * Never the raw body, which can be large and ends up in job errors and logs.
 */
export async function githubError(method: string, path: string, response: Response): Promise<string> {
  let message = "";
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body?.message === "string") message = body.message.slice(0, 200);
  } catch {
    message = "";
  }
  return `GitHub ${method} ${path} failed: ${response.status}${message ? ` ${message}` : ""}`;
}

/** Longest a single GitHub API call may take; the caller's signal can end it sooner. */
export const GITHUB_CALL_TIMEOUT_MS = 5_000;

/** GitHub answered, but not with success. */
export class GitHubApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function githubFetch(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  const timeout = AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS);
  const response = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "limpid-gate",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    cache: "no-store",
  });
  if (!response.ok) throw new GitHubApiError(response.status, await githubError(init.method ?? "GET", path, response));
  return response;
}

async function github<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  return (await (await githubFetch(path, token, init)).json()) as T;
}

/** Largest diff we accept from GitHub; a bigger one is too large to review, whatever the policy cap says. */
export const MAX_DIFF_BYTES = 2_000_000;

/**
 * The diff between two commits as GitHub's three-dot compare shows it: the
 * changes on `head` since it left `base` (what the pull request shows).
 * Returns null when GitHub can't produce it or it's over MAX_DIFF_BYTES.
 */
export async function compareDiff(token: string, owner: string, repo: string, base: string, head: string, signal?: AbortSignal): Promise<string | null> {
  const path = `/repos/${owner}/${repo}/compare/${base}...${head}`;
  const timeout = AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS);
  const response = await fetch(`${GITHUB_API}${path}`, {
    headers: {
      accept: "application/vnd.github.diff",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "limpid-gate",
    },
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  // GitHub answers 406 or 422 when a diff is too large or too slow to generate.
  if (response.status === 406 || response.status === 422) return null;
  if (!response.ok) throw new Error(await githubError("GET", path, response));
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > MAX_DIFF_BYTES) return null;
  const text = await response.text();
  return text.length > MAX_DIFF_BYTES ? null : text;
}

export interface GitHubAppConfig {
  appId: string;
  privateKeyPem: string;
}

export function readAppConfig(): GitHubAppConfig {
  const appId = process.env.GITHUB_APP_ID;
  const key = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!appId || !key) throw new Error("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be set");
  // Secrets are stored with literal "\n" escapes; turn them back into newlines.
  return { appId, privateKeyPem: key.replace(/\\n/g, "\n") };
}

export async function installationToken(config: GitHubAppConfig, installationId: number, signal?: AbortSignal): Promise<string> {
  const jwt = createAppJwt(config.appId, config.privateKeyPem);
  const result = await github<{ token: string }>(`/app/installations/${installationId}/access_tokens`, jwt, {
    method: "POST",
    signal,
  });
  return result.token;
}

export type CheckConclusion = "success" | "failure" | "neutral" | "action_required";

export interface GateCheck {
  owner: string;
  repo: string;
  headSha: string;
  /** null while evidence is still missing or running. */
  conclusion: CheckConclusion | null;
  title: string;
  summary: string;
}

/**
 * Publish a new `limpid/gate` check run on the head SHA. GitHub uses the
 * newest check run with this name, so publishing again replaces the verdict.
 */
export async function publishGateCheck(token: string, check: GateCheck, signal?: AbortSignal): Promise<{ id: number }> {
  const body =
    check.conclusion === null
      ? { status: "in_progress" }
      : { status: "completed", conclusion: check.conclusion, completed_at: new Date().toISOString() };
  return github<{ id: number }>(`/repos/${check.owner}/${check.repo}/check-runs`, token, {
    method: "POST",
    signal,
    body: JSON.stringify({
      name: "limpid/gate",
      head_sha: check.headSha,
      ...body,
      output: { title: check.title, summary: check.summary },
    }),
  });
}

/** Null instead of an error when GitHub answers 404. */
async function orNull<T>(answer: Promise<T>): Promise<T | null> {
  try {
    return await answer;
  } catch (e) {
    if (e instanceof GitHubApiError && e.status === 404) return null;
    throw e;
  }
}

/** The App's installation on a repository, or null if there is none (or no such repository). */
export async function repoInstallation(config: ReturnType<typeof readAppConfig>, owner: string, repo: string, signal?: AbortSignal): Promise<number | null> {
  const found = await orNull(github<{ id: number }>(`/repos/${owner}/${repo}/installation`, createAppJwt(config.appId, config.privateKeyPem), { signal }));
  return found?.id ?? null;
}

/** GitHub's id of the repository with this name now, or null if there's no such one. */
export async function repoId(token: string, owner: string, repo: string): Promise<number | null> {
  return (await orNull(github<{ id: number }>(`/repos/${owner}/${repo}`, token)))?.id ?? null;
}

/**
 * The account's current login if it can write to the repository now, else null.
 * Logins can be renamed and reused, so the answer must be for the same account id.
 */
export function writerLogin(token: string, owner: string, repo: string, githubUserId: number): Promise<string | null> {
  // GitHub reports "maintain" as write and "triage" as read here.
  return loginWith(["admin", "write"], token, owner, repo, githubUserId);
}

/** The same for administering the repository (T-029). */
export function adminLogin(token: string, owner: string, repo: string, githubUserId: number): Promise<string | null> {
  return loginWith(["admin"], token, owner, repo, githubUserId);
}

async function loginWith(permissions: readonly string[], token: string, owner: string, repo: string, githubUserId: number): Promise<string | null> {
  const user = await orNull(github<{ login: string }>(`/user/${githubUserId}`, token));
  if (!user) return null;
  const path = `/repos/${owner}/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`;
  const access = await orNull(github<{ permission: string; user: { id: number } | null }>(path, token));
  return access?.user?.id === githubUserId && permissions.includes(access.permission) ? user.login : null;
}

/** The pull request, or null if there's no such one. */
export function findPull(token: string, owner: string, repo: string, pullNumber: number): Promise<ApiPull | null> {
  return orNull(getPull(token, owner, repo, pullNumber));
}

/**
 * A file on a branch as text, or null if the branch doesn't have it. Stops
 * downloading once it has more than `maxBytes`, so a result longer than that
 * is cut off: the caller must reject it as too large.
 */
export async function readBranchFile(token: string, owner: string, repo: string, path: string, branch: string, maxBytes: number, signal?: AbortSignal): Promise<string | null> {
  const url = `/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(`refs/heads/${branch}`)}`;
  const timeout = AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS);
  const response = await fetch(`${GITHUB_API}${url}`, {
    headers: {
      accept: "application/vnd.github.raw+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "limpid-gate",
    },
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(await githubError("GET", url, response));
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the download.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    size += chunk.byteLength;
    if (size > maxBytes) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface ApiPull {
  number: number;
  state: "open" | "closed";
  head: { sha: string; repo: { id: number; full_name: string } | null };
  base: { sha: string; ref: string; repo: { id: number; full_name: string; private?: boolean } };
}

/** The PR as GitHub reports it now (not as a webhook snapshot). */
export async function getPull(token: string, owner: string, repo: string, pullNumber: number, signal?: AbortSignal): Promise<ApiPull> {
  return github<ApiPull>(`/repos/${owner}/${repo}/pulls/${pullNumber}`, token, { signal });
}

/** Open PRs whose head is this commit; covers check runs that arrive with an empty pull_requests list. */
export async function openPullsForCommit(token: string, owner: string, repo: string, sha: string, signal?: AbortSignal): Promise<number[]> {
  const pulls = await github<{ number: number; state: string }[]>(`/repos/${owner}/${repo}/commits/${sha}/pulls`, token, { signal });
  return pulls.filter((p) => p.state === "open").map((p) => p.number);
}

export interface ApiCheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  output?: { summary?: string | null };
  app: { id: number } | null;
}

export interface CheckRunList {
  runs: ApiCheckRun[];
  /** GitHub's total_count for the commit. */
  totalCount: number;
  /** False when we could not read every run (more than MAX_CHECK_RUN_PAGES pages). */
  complete: boolean;
}

export const CHECK_RUNS_PER_PAGE = 100;
export const MAX_CHECK_RUN_PAGES = 10;

/**
 * Read check-run pages until we have total_count runs, a short page, or the
 * page cap. Runs are de-duplicated by id, because a run added while we page
 * can shift an item onto the next page. Callers must treat `complete: false`
 * as "unknown" and keep the gate closed: judging a partial list could miss
 * the newest failing run of a trusted check (Gemini review, PR #4).
 */
export async function collectCheckRunPages(
  fetchPage: (page: number) => Promise<{ total_count: number; check_runs: ApiCheckRun[] }>,
  maxPages = MAX_CHECK_RUN_PAGES,
): Promise<CheckRunList> {
  const byId = new Map<number, ApiCheckRun>();
  let totalCount = 0;
  for (let page = 1; page <= maxPages; page++) {
    const result = await fetchPage(page);
    totalCount = Math.max(totalCount, result.total_count);
    for (const run of result.check_runs) byId.set(run.id, run);
    if (result.check_runs.length < CHECK_RUNS_PER_PAGE || byId.size >= totalCount) {
      return { runs: [...byId.values()], totalCount, complete: byId.size >= totalCount };
    }
  }
  return { runs: [...byId.values()], totalCount, complete: byId.size >= totalCount };
}

/** Every check run GitHub reports on a commit, across pages. */
export async function listCheckRuns(token: string, owner: string, repo: string, sha: string, signal?: AbortSignal): Promise<CheckRunList> {
  return collectCheckRunPages((page) =>
    github<{ total_count: number; check_runs: ApiCheckRun[] }>(
      `/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=${CHECK_RUNS_PER_PAGE}&page=${page}&filter=all`,
      token,
      { signal },
    ),
  );
}

/** One attempt to deliver a webhook. Redeliveries share the guid. */
export interface AppDelivery {
  /** A string: GitHub's delivery ids can exceed Number.MAX_SAFE_INTEGER. */
  id: string;
  guid: string;
  deliveredAt: Date;
  /** 0 when GitHub got no answer. */
  statusCode: number;
}

export const MAX_DELIVERY_PAGES = 5;

/** The App's webhook deliveries since `since`, newest first (GitHub's order). */
export async function listAppDeliveries(config: GitHubAppConfig, since: Date, signal?: AbortSignal): Promise<{ deliveries: AppDelivery[]; complete: boolean }> {
  const jwt = createAppJwt(config.appId, config.privateKeyPem);
  const deliveries: AppDelivery[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_DELIVERY_PAGES; page++) {
    const path: string = `/app/hook/deliveries?per_page=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const response = await githubFetch(path, jwt, { signal });
    // Quote the ids before parsing, so large ones keep every digit.
    const rows = JSON.parse((await response.text()).replace(/"id":\s*(\d+)/g, '"id":"$1"')) as { id: string; guid: string; delivered_at: string; status_code: number | null }[];
    for (const r of rows) {
      const deliveredAt = new Date(r.delivered_at);
      if (deliveredAt < since) return { deliveries, complete: true };
      deliveries.push({ id: r.id, guid: r.guid, deliveredAt, statusCode: r.status_code ?? 0 });
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
    cursor = next ? new URL(next).searchParams.get("cursor") : null;
    if (!cursor) return { deliveries, complete: true };
  }
  return { deliveries, complete: false };
}

/** Ask GitHub to send one delivery again. It answers 202 and sends it later. */
export async function redeliverAppDelivery(config: GitHubAppConfig, id: string, signal?: AbortSignal): Promise<void> {
  if (!/^\d+$/.test(id)) throw new Error("invalid delivery id");
  await githubFetch(`/app/hook/deliveries/${id}/attempts`, createAppJwt(config.appId, config.privateKeyPem), { method: "POST", signal });
}
