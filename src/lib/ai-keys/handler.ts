/**
 * Saving a repository's own AI keys (T-029), with its dependencies injected.
 *
 * Only someone who administers the repository on GitHub right now may see which keys are saved, save one or
 * delete one. Nothing here returns or logs a key or any part of one.
 */
import type { AiKeyStore } from "../ledger/store";
import { hostedServiceOf, type HostedService } from "../review/hosted";
import type { Signer } from "../signoff/handler";
import { sealKey, servicesOf, unsealKey } from "./vault";

export interface AiKeysRepo {
  githubInstallationId: number;
  githubRepoId: number;
  isAdmin(githubUserId: number): Promise<boolean>;
}

export interface AiKeysDeps {
  store: AiKeyStore;
  /** Every configured reviewer model, backups included. */
  modelIds: readonly string[];
  /** The installations that use the operator's keys. */
  operators: ReadonlySet<number>;
  masterKey: Buffer | null;
  signer(request: Request): Promise<Signer | null>;
  /** null if the App isn't installed on the repository (or it doesn't exist). */
  repo(owner: string, repo: string): Promise<AiKeysRepo | null>;
  log?: (event: Record<string, unknown>) => void;
}

export interface KeysView {
  /** operator: reviews run on the operator's keys, and the repository can't save its own. */
  mode: "own" | "operator";
  canSave: boolean;
  /** bedrock: a configured reviewer or backup runs on Bedrock, so no key makes this repository reviewable. */
  blocked: "bedrock" | null;
  /** What the configured reviewers need, and every other key that is stored, so that it can be deleted. */
  services: {
    service: HostedService;
    /** When the stored key was saved, whether or not it can be used. */
    savedAt: string | null;
    /** A configured reviewer or backup uses this service. */
    needed: boolean;
    /** A key is stored and opens. False for one sealed with another master key: it has to be saved again. */
    usable: boolean;
  }[];
}

const SERVICES: readonly HostedService[] = ["OpenRouter", "Groq"];
const KEY = /^[\x21-\x7e]{20,300}$/;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
// One answer for "no such repository", "not installed" and "not an admin", so it can't be used to probe private repositories.
const notFound = () => reply(404, { error: "not_found", message: "No such repository, Limpid Gate isn't installed there, or your GitHub account doesn't administer it." });
const badRequest = (message: string) => reply(400, { error: "bad_request", message });

/** `makeDeps` runs inside the error handling, so a bad setting is a clean 502 too. */
export async function handleAiKeys(request: Request, params: { owner: string; repo: string }, makeDeps: () => AiKeysDeps): Promise<Response> {
  let log: NonNullable<AiKeysDeps["log"]> = (e) => console.log(JSON.stringify({ source: "ai-keys", ...e }));
  try {
    const deps = makeDeps();
    log = deps.log ?? log;
    return await handle(request, params, deps, log);
  } catch (e) {
    log({ error: e instanceof Error ? e.message : String(e) });
    return reply(502, { error: "unavailable", message: "Couldn't check this repository's keys. Try again." });
  }
}

async function handle(request: Request, params: { owner: string; repo: string }, deps: AiKeysDeps, log: (event: Record<string, unknown>) => void): Promise<Response> {
  const action = request.method === "PUT" ? "save" : request.method === "DELETE" ? "delete" : "read";
  // The session is a cookie, so another site could make the browser send it. Browsers set this header; pages can't.
  if (action !== "read" && request.headers.get("sec-fetch-site") !== "same-origin") return reply(403, { error: "cross_site" });
  for (const name of [params.owner, params.repo]) if (!NAME.test(name) || /^\.+$/.test(name)) return notFound();

  let service: HostedService | undefined;
  let key = "";
  if (action !== "read") {
    const body = (await request.json().catch(() => null)) as { service?: unknown; key?: unknown } | null;
    service = SERVICES.find((s) => s === body?.service);
    if (!service) return badRequest(`service must be one of: ${SERVICES.join(", ")}`);
    if (action === "save") {
      key = typeof body?.key === "string" ? body.key.trim() : "";
      if (!KEY.test(key)) return badRequest("That doesn't look like an API key: it must be 20 to 300 characters, with no spaces.");
    }
  }

  const signer = await deps.signer(request);
  if (!signer) return reply(401, { error: "signed_out" });
  if (signer.githubUserId === null) return reply(403, { error: "no_github_account", message: "Sign in with GitHub to manage this repository's keys." });
  const repo = await deps.repo(params.owner, params.repo);
  if (!repo || !(await repo.isAdmin(signer.githubUserId))) return notFound();

  const operator = deps.operators.has(repo.githubInstallationId);
  const needed = servicesOf(deps.modelIds);
  if (service) {
    if (action === "save") {
      if (operator) return reply(409, { error: "operator" });
      if (!deps.masterKey) return reply(503, { error: "not_configured", message: "This server can't store keys yet. Ask its operator to finish setting it up." });
      // It would never be used.
      if (!needed.includes(service)) return badRequest(`The reviewers don't use ${service}, so no key is needed for it.`);
      await deps.store.saveAiKey(repo, service, sealKey(deps.masterKey, repo, service, key));
    } else {
      await deps.store.deleteAiKey(repo, service);
    }
    log({ action, service, installation: repo.githubInstallationId, repo: repo.githubRepoId, githubUserId: signer.githubUserId });
  }

  const saved = await deps.store.aiKeys(repo);
  const view: KeysView = {
    mode: operator ? "operator" : "own",
    canSave: !operator && deps.masterKey !== null,
    blocked: !operator && deps.modelIds.some((id) => !hostedServiceOf(id)) ? "bedrock" : null,
    services: SERVICES.flatMap((s) => {
      const row = saved.find((r) => r.service === s);
      if (!row && !needed.includes(s)) return [];
      const usable = !!row && deps.masterKey !== null && unsealKey(deps.masterKey, repo, s, row.sealed) !== null;
      return [{ service: s, savedAt: row?.savedAt ?? null, needed: needed.includes(s), usable }];
    }),
  };
  return reply(200, view);
}
