// Small helpers over the `gh` CLI, so these scripts use Chintan's existing login.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const DEMO = "magiccreater/limpid-gate-demo";
export const ACTIONS_APP_ID = 15368; // GitHub Actions, producer of the demo's "verify" check
export const GATE = "limpid/gate";

/** Calls `gh api`; returns { ok, status, json, error }. Never throws on HTTP errors. */
export function api(method, path, body) {
  const args = ["api", "-X", method, path, "-H", "Accept: application/vnd.github+json", "-i"];
  if (body !== undefined) args.push("--input", "-");
  const r = spawnSync("gh", args, { input: body === undefined ? undefined : JSON.stringify(body), encoding: "utf8" });
  const raw = r.stdout ?? "";
  const split = raw.search(/\r?\n\r?\n/);
  const head = split >= 0 ? raw.slice(0, split) : raw;
  const text = split >= 0 ? raw.slice(split).trim() : "";
  const status = Number(/^HTTP\/[\d.]+ (\d+)/m.exec(head)?.[1] ?? 0);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: status >= 200 && status < 300, status, json, error: r.status === 0 ? null : (json?.message ?? r.stderr.trim()) };
}

export function must(method, path, body) {
  const r = api(method, path, body);
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status}: ${r.error}`);
  return r.json;
}

export function graphql(query, variables) {
  return must("POST", "graphql", { query, variables }).data;
}

/** The App id is not secret; read only that field. */
export function ourAppId() {
  const f = JSON.parse(readFileSync(".secrets/github-app.json", "utf8"));
  if (!Number.isInteger(f.id)) throw new Error(".secrets/github-app.json has no numeric id");
  return f.id;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
