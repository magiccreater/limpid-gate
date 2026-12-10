#!/usr/bin/env node
// T-004: prove GitHub itself refuses the merge when the evidence is stale.
//
//   node scripts/t004/prove-enforcement.mjs [--keep]
//
// On the demo repo, against a disposable protected branch proof-base/t004-<stamp>
// copied from main (never main itself): open a PR (v1), wait for CI + limpid/gate green and GitHub
// saying "mergeable"; push v2 and time how long until limpid/gate goes pending;
// try to merge v2 (GitHub must refuse); wait for fresh green; check mergeable
// again. Then close the PR and delete both branches (unless --keep). Nothing is
// ever merged into the demo's main; at worst a merge lands on the throwaway base. Writes docs/proofs/t004-<timestamp>.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { ACTIONS_APP_ID, DEMO, GATE, api, graphql, must, ourAppId, sleep } from "./gh.mjs";
import { PROOF_BASE_PREFIX, isGateRejection, isProofBase, rulesRequireGate } from "./proof-checks.mjs";

const keep = process.argv.includes("--keep");
const appId = ourAppId();
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const branch = `proof/t004-${stamp}`;
const baseBranch = `${PROOF_BASE_PREFIX}t004-${stamp}`;
if (!isProofBase(baseBranch)) throw new Error(`Refusing non-disposable base ${baseBranch}`);
const file = `proofs/t004-${stamp}.md`;
const record = { task: "T-004", repo: DEMO, appId, startedAt: new Date().toISOString(), steps: [] };
const t0 = Date.now();
const step = (name, data = {}) => {
  const entry = { name, atSeconds: +((Date.now() - t0) / 1000).toFixed(1), ...data };
  record.steps.push(entry);
  console.log(`[${String(entry.atSeconds).padStart(6)}s] ${name}${Object.keys(data).length ? " " + JSON.stringify(data) : ""}`);
};

function runsOn(sha) {
  return must("GET", `repos/${DEMO}/commits/${sha}/check-runs?per_page=100&filter=all`).check_runs;
}
const newest = (runs, name, app) =>
  runs.filter((r) => r.name === name && r.app?.id === app).sort((a, b) => b.id - a.id)[0];

async function waitFor(label, fn, timeoutMs = 10 * 60_000, everyMs = 2_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(everyMs);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const green = (sha) => () => {
  const runs = runsOn(sha);
  const ci = newest(runs, "verify", ACTIONS_APP_ID);
  const gate = newest(runs, GATE, appId);
  if (ci?.conclusion === "failure" || gate?.conclusion === "failure") throw new Error(`Unexpected failure on ${sha}: ci=${ci?.conclusion} gate=${gate?.conclusion}`);
  return ci?.conclusion === "success" && gate?.conclusion === "success" ? { ciRun: ci.id, gateRun: gate.id } : null;
};

const mergeState = (number) => () => {
  const [owner, name] = DEMO.split("/");
  const pr = graphql(
    `query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){mergeStateStatus mergeable headRefOid}}}`,
    { o: owner, n: name, p: number },
  ).repository.pullRequest;
  return pr.mergeStateStatus === "UNKNOWN" ? null : pr;
};

function putFile(content, message, sha) {
  return must("PUT", `repos/${DEMO}/contents/${file}`, {
    message,
    content: Buffer.from(content).toString("base64"),
    branch,
    ...(sha ? { sha } : {}),
  });
}

let pr = null;
let createdBase = false;
let createdHead = false;
try {
  const ruleset = (api("GET", `repos/${DEMO}/rulesets`).json ?? []).find((r) => r.name === "Limpid Gate required");
  if (!ruleset) throw new Error("No 'Limpid Gate required' ruleset: run scripts/t004/apply-ruleset.mjs first.");
  step("ruleset present", { rulesetId: ruleset.id });

  const base = must("GET", `repos/${DEMO}/git/ref/heads/main`).object.sha;
  must("POST", `repos/${DEMO}/git/refs`, { ref: `refs/heads/${baseBranch}`, sha: base });
  createdBase = true;
  const rules = must("GET", `repos/${DEMO}/rules/branches/${encodeURIComponent(baseBranch)}`);
  if (!rulesRequireGate(rules, appId)) throw new Error(`${baseBranch} is not protected by ${GATE} pinned to App ${appId}: re-run apply-ruleset.mjs.`);
  step("disposable base protected", { base: baseBranch });
  must("POST", `repos/${DEMO}/git/refs`, { ref: `refs/heads/${branch}`, sha: base });
  createdHead = true;
  const v1 = putFile(`# T-004 proof\n\nv1 at ${new Date().toISOString()}\n`, "T-004 proof: v1");
  pr = must("POST", `repos/${DEMO}/pulls`, {
    title: `T-004 enforcement proof ${stamp}`,
    head: branch,
    base: baseBranch,
    body: "Automated T-004 run (scripts/t004/prove-enforcement.mjs). It is closed without merging.",
  });
  step("v1 PR opened", { pr: pr.html_url, head: v1.commit.sha });

  step("v1 green", await waitFor("v1 CI and gate green", green(v1.commit.sha)));
  const s1 = await waitFor("v1 merge state", mergeState(pr.number));
  step("v1 merge state", { mergeStateStatus: s1.mergeStateStatus });
  if (s1.mergeStateStatus !== "CLEAN") throw new Error(`Expected CLEAN after v1 green, got ${s1.mergeStateStatus}`);

  const v2 = putFile(`# T-004 proof\n\nv2 at ${new Date().toISOString()}\n`, "T-004 proof: v2", v1.content.sha);
  const pushedAt = Date.now();
  step("v2 pushed", { head: v2.commit.sha });

  await waitFor(
    "gate pending on v2",
    () => {
      const gate = newest(runsOn(v2.commit.sha), GATE, appId);
      return gate && gate.status !== "completed" ? gate : null;
    },
    3 * 60_000,
    500,
  );
  step("v2 gate pending", { secondsAfterPush: +((Date.now() - pushedAt) / 1000).toFixed(1) });

  const s2 = await waitFor("v2 merge state", mergeState(pr.number));
  const attempt = api("PUT", `repos/${DEMO}/pulls/${pr.number}/merge`, { sha: v2.commit.sha, merge_method: "merge" });
  step("v2 merge attempt", { mergeStateStatus: s2.mergeStateStatus, httpStatus: attempt.status, githubSays: attempt.error });
  if (attempt.ok) throw new Error(`GitHub MERGED into ${baseBranch} while the gate was pending. Enforcement is NOT working.`);
  if (!isGateRejection(attempt, GATE)) throw new Error(`Merge was refused, but not by the ${GATE} rule (HTTP ${attempt.status}: ${attempt.error}). Not proof.`);

  step("v2 green", await waitFor("v2 CI and gate green", green(v2.commit.sha)));
  const s3 = await waitFor("v2 merge state", mergeState(pr.number));
  step("v2 merge state", { mergeStateStatus: s3.mergeStateStatus });
  if (s3.mergeStateStatus !== "CLEAN") throw new Error(`Expected CLEAN after fresh green, got ${s3.mergeStateStatus}`);

  record.result = "pass";
  record.gatePendingSecondsAfterPush = record.steps.find((s) => s.name === "v2 gate pending").secondsAfterPush;
} catch (e) {
  record.result = "fail";
  record.error = String(e.message ?? e);
  console.error(`FAIL: ${record.error}`);
  process.exitCode = 1;
} finally {
  if (!keep) {
    // Report every cleanup failure (Codex review, PR #6): a left-open PR or branch must not pass silently.
    const actions = [
      ...(pr ? [["close PR", "PATCH", `repos/${DEMO}/pulls/${pr.number}`, { state: "closed" }]] : []),
      ...(createdHead ? [["delete head branch", "DELETE", `repos/${DEMO}/git/refs/heads/${branch}`]] : []),
      ...(createdBase ? [["delete base branch", "DELETE", `repos/${DEMO}/git/refs/heads/${baseBranch}`]] : []),
    ];
    const failures = [];
    for (const [label, method, path, body] of actions) {
      const r = api(method, path, body);
      if (!r.ok) failures.push({ action: label, path, httpStatus: r.status, githubSays: r.error });
    }
    record.cleanup = { ok: failures.length === 0, actions: actions.map(([label]) => label), failures };
    if (failures.length) {
      step("cleanup FAILED", { failures });
      console.error(`Cleanup failed for: ${failures.map((f) => f.action).join(", ")}. Close or delete them by hand on ${DEMO}.`);
      process.exitCode = 1;
    } else {
      step("cleaned up", { closedPr: pr?.number ?? null, deletedBranches: [createdHead && branch, createdBase && baseBranch].filter(Boolean) });
    }
  }
  record.finishedAt = new Date().toISOString();
  mkdirSync("docs/proofs", { recursive: true });
  const out = `docs/proofs/t004-${stamp}.json`;
  writeFileSync(out, JSON.stringify(record, null, 2) + "\n");
  const cleanupNote = record.cleanup && !record.cleanup.ok ? " (cleanup FAILED, see record)" : "";
  console.log(`${record.result.toUpperCase()}${cleanupNote}. Record: ${out}`);
}
