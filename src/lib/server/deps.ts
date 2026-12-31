/**
 * Real dependencies for the webhook and the outbox drain, built from the
 * environment. Server-only (import it only from route handlers): the ledger
 * client is service_role (SigV4) and bypasses RLS.
 */
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { adminLogin, compareDiff, findPull, getPull, installationToken, listAppDeliveries, listCheckRuns, openPullsForCommit, publishGateCheck, readAppConfig, readBranchFile, redeliverAppDelivery, repoId, repoInstallation, writerLogin, type ApiPull, type GitHubAppConfig } from "../github/app";
import type { DeliveryApi } from "../github/redeliver";
import { jobRunner, type RepoGitHub, type WebhookDeps } from "../github/webhook-handler";
import { runReconcileJobs } from "../gate/jobs";
import type { PullSnapshot } from "../gate/reconcile";
import { MAX_POLICY_BYTES, parseRepoPolicy, POLICY_FILE } from "../gate/repo-policy";
import { parseTrustedChecks } from "../gate/spike";
import type { AiKeysDeps } from "../ai-keys/handler";
import { openKeys, parseMasterKey, parseOperatorInstallations, servicesOf } from "../ai-keys/vault";
import { PostgresLedgerStore, type AiKeyStore } from "../ledger/store";
import { parseReviewerIds, resolveReviewers } from "../review/allowlist";
import { bedrockClient, bedrockReviewModel, type ConverseClient } from "../review/bedrock";
import { parsePriceTable } from "../review/cost";
import { HOSTED_PRICES, hostedReviewModel, hostedServiceOf } from "../review/hosted";
import type { ModelChoice, ReviewConfig } from "../review/jobs";
import { candidatesOf, type ReviewModel } from "../review/types";
import type { SignoffDeps } from "../signoff/handler";
import { requestSigner } from "./signer";

/** Default daily model-review budget per installation, in USD, when LIMPID_REVIEW_DAILY_CAP_USD is unset. */
export const DEFAULT_REVIEW_DAILY_CAP_USD = 1;

/**
 * Review configuration from the environment (T-008b). With LIMPID_REVIEWER_MODELS unset there are no
 * reviewers and the gate behaves as before. The Bedrock client (T-008c) needs BEDROCK_REGION, which the
 * app's Bedrock integration sets; without it a configured review records an error, so the gate stays
 * closed rather than passing unreviewed. `openrouter/...` and `groq/...` reviewers (T-026) need OPENROUTER_API_KEY
 * and GROQ_API_KEY in the same way. Only the list decides where code is sent: a backup is used only if it is named there.
 *
 * This is the operator's own setup, with the operator's keys. Never run jobs with it: the app uses `appReviewConfig`.
 */
export function reviewConfig(
  env: Record<string, string | undefined> = process.env,
  makeClient: (region: string) => ConverseClient = bedrockClient,
): ReviewConfig {
  const prices = { ...HOSTED_PRICES, ...parsePriceTable(env.LIMPID_MODEL_PRICES) };
  const reviewers = resolveReviewers(parseReviewerIds(env.LIMPID_REVIEWER_MODELS), prices);
  const cap = env.LIMPID_REVIEW_DAILY_CAP_USD === undefined ? DEFAULT_REVIEW_DAILY_CAP_USD : Number(env.LIMPID_REVIEW_DAILY_CAP_USD);
  if (!Number.isFinite(cap) || cap < 0) throw new Error("LIMPID_REVIEW_DAILY_CAP_USD must be a non-negative number");
  const skip = env.LIMPID_SKIP_BLOCKED_REVIEWS?.trim() || "false";
  if (skip !== "true" && skip !== "false") throw new Error("LIMPID_SKIP_BLOCKED_REVIEWS must be true or false");
  const region = env.BEDROCK_REGION?.trim();
  const keys = { OpenRouter: env.OPENROUTER_API_KEY?.trim(), Groq: env.GROQ_API_KEY?.trim() };
  const ids = reviewers.flatMap(candidatesOf);
  const bedrock = region && ids.some((id) => !hostedServiceOf(id)) ? bedrockReviewModel(makeClient(region)) : undefined;
  const hosted = hostedReviewModel(keys);
  const clientFor = (id: string) => {
    const service = hostedServiceOf(id);
    return !service ? bedrock : keys[service] ? hosted : undefined;
  };
  // Every reviewer must count toward the quorum, and a backup without a client is a setup mistake better seen
  // now than in an outage, so one missing client leaves them all unconnected.
  const model: ReviewModel | undefined =
    ids.length > 0 && ids.every(clientFor)
      ? {
          inputCeiling: (id) => clientFor(id)?.inputCeiling?.(id),
          outputCeiling: (id) => clientFor(id)?.outputCeiling?.(id),
          timeoutMs: (id) => clientFor(id)?.timeoutMs?.(id),
          publicOnly: (id) => clientFor(id)?.publicOnly?.(id) ?? false,
          complete: (request) => clientFor(request.modelId)!.complete(request),
        }
      : undefined;
  return { reviewers, prices, dailyCapUsd: cap, model, ...(reviewers.length ? { requireTrustedAuthor: true } : {}), ...(skip === "true" ? { skipBlocked: true } : {}) };
}

/**
 * The configuration the app runs with (T-029): the operator's client goes only to the installations in
 * LIMPID_OPERATOR_INSTALLATIONS. Every other repository needs its own key for each hosted service the reviewers use.
 */
export function appReviewConfig(keyStore: AiKeyStore, env: Record<string, string | undefined> = process.env, makeClient?: (region: string) => ConverseClient): ReviewConfig {
  const operators = parseOperatorInstallations(env.LIMPID_OPERATOR_INSTALLATIONS);
  const config = reviewConfig(env, makeClient);
  const ids = config.reviewers.flatMap(candidatesOf);
  const services = servicesOf(ids);
  const missing = (detail: string): ModelChoice => ({ missing: { title: "AI key missing", detail } });
  return {
    ...config,
    async modelFor(repo) {
      if (operators.has(repo.githubInstallationId)) return { model: config.model };
      if (ids.some((id) => !hostedServiceOf(id))) {
        return missing("A configured reviewer runs on Amazon Bedrock, which only the operator's own repositories may use. No key can be added for it, so this repository can't be reviewed here.");
      }
      const own = await openKeys(keyStore, masterKey(env), repo);
      if (services.some((s) => !own[s])) {
        return missing(`This repository is reviewed with its own AI keys, and needs one for each of: ${services.join(", ")}. A repository admin can save them in Limpid Gate's settings for this repository. After that, the review can take an hour or more to start.`);
      }
      return { model: hostedReviewModel(own) };
    },
  };
}

/** Null: nobody can save or use their own keys, so their gates stay closed. */
function masterKey(env: Record<string, string | undefined>): Buffer | null {
  const key = parseMasterKey(env.LIMPID_KEY_ENCRYPTION_KEY);
  if (!key && env.LIMPID_KEY_ENCRYPTION_KEY?.trim()) console.error(JSON.stringify({ source: "ai-keys", error: "LIMPID_KEY_ENCRYPTION_KEY must be 32 bytes in base64; repositories' own keys can't be used" }));
  return key;
}

/** Start this app's jobs route and stop waiting once the request is on its way. */
async function kickDrain(origin: string): Promise<void> {
  const secret = process.env.LIMPID_DRAIN_SECRET;
  if (!secret) return;
  try {
    await fetch(`${origin}/api/internal/jobs/drain`, {
      method: "POST",
      headers: { "x-limpid-drain-secret": secret },
      cache: "no-store",
      signal: AbortSignal.timeout(1_500),
    });
  } catch {
    // Expected: we abort long before the drain answers; it keeps running in its own request.
  }
}

let store: PostgresLedgerStore | null = null;

/** The service_role ledger store. Locally the SDK signs with placeholder credentials. */
export function ledgerStore(): PostgresLedgerStore {
  if (store) return store;
  const url = process.env.AMPLIFY_BACKEND_URL;
  if (!url) throw new Error("AMPLIFY_BACKEND_URL must be set (Amplify injects it on deploy; `aws amplifygen3 local run` locally)");
  store = new PostgresLedgerStore(createClient(url, { awsCredentialsProvider: fromNodeProviderChain() }));
  return store;
}

async function pullSnapshot(token: string, owner: string, repo: string, pull: ApiPull, signal?: AbortSignal): Promise<PullSnapshot> {
  return {
    number: pull.number,
    state: pull.state,
    headSha: pull.head.sha,
    // Compare ids, not names: names change on rename and differ in case.
    // A deleted fork has no head repo; treat it as a fork (fail-closed).
    isFork: pull.head.repo?.id !== pull.base.repo.id,
    baseSha: pull.base.sha,
    baseRepoId: pull.base.repo.id,
    baseRepoName: pull.base.repo.full_name,
    isPublic: pull.base.repo.private === false,
    // The base branch's tip, not the PR: a pull request can't change the rules that judge it.
    repoPolicy: parseRepoPolicy(await readBranchFile(token, owner, repo, POLICY_FILE, pull.base.ref, MAX_POLICY_BYTES, signal)),
  };
}

function repoGitHub(config: GitHubAppConfig, token: string, owner: string, repo: string): RepoGitHub {
  return {
    installation: (signal) => repoInstallation(config, owner, repo, signal),
    getPull: async (prNumber, signal) => pullSnapshot(token, owner, repo, await getPull(token, owner, repo, prNumber, signal), signal),
    async listCheckRuns(sha, signal) {
      const list = await listCheckRuns(token, owner, repo, sha, signal);
      const runs = list.runs.map((r) => ({
        id: r.id,
        name: r.name,
        headSha: r.head_sha,
        status: r.status,
        conclusion: r.conclusion,
        producerAppId: r.app?.id ?? null,
        startedAt: r.started_at ?? null,
        summary: r.output?.summary ?? null,
      }));
      return { runs, complete: list.complete, totalCount: list.totalCount };
    },
    openPullsForCommit: (sha, signal) => openPullsForCommit(token, owner, repo, sha, signal),
    compareDiff: (base, head, signal) => compareDiff(token, owner, repo, base, head, signal),
    async publish(sha, verdict, signal) {
      await publishGateCheck(token, {
        owner,
        repo,
        headSha: sha,
        conclusion: verdict.kind === "pending" ? null : verdict.kind === "pass" ? "success" : "failure",
        title: verdict.kind === "pass" ? "Fresh evidence passed" : verdict.kind === "fail" ? "Evidence failed" : "Waiting for fresh evidence",
        summary: verdict.summary,
      }, signal);
    },
  };
}

/** The App's own webhook deliveries. */
export function deliveryApi(): DeliveryApi {
  const config = readAppConfig();
  return {
    list: (since, signal) => listAppDeliveries(config, since, signal),
    redeliver: (id, signal) => redeliverAppDelivery(config, id, signal),
  };
}

export function webhookDeps(): WebhookDeps {
  const config = readAppConfig();
  const store = ledgerStore();
  const tokens = new Map<number, Promise<string>>();
  return {
    secret: process.env.GITHUB_WEBHOOK_SECRET ?? "",
    trusted: parseTrustedChecks(process.env.LIMPID_TRUSTED_CHECKS),
    ourAppId: Number(config.appId),
    store,
    reviews: appReviewConfig(store),
    kickDrain,
    async github(githubInstallationId, owner, repo, signal) {
      if (!tokens.has(githubInstallationId)) {
        const token = installationToken(config, githubInstallationId, signal);
        // Don't keep a failed or cancelled fetch: the next caller asks GitHub again.
        token.catch(() => tokens.delete(githubInstallationId));
        tokens.set(githubInstallationId, token);
      }
      return repoGitHub(config, await tokens.get(githubInstallationId)!, owner, repo);
    },
  };
}

/** How long a sign-off waits for the gate to be published; the queued job is retried after that. */
const SIGNOFF_RECONCILE_MS = 20_000;

export function signoffDeps(): SignoffDeps {
  const deps = webhookDeps();
  return {
    store: deps.store,
    trusted: deps.trusted,
    reviews: deps.reviews,
    signer: (request) => requestSigner(request),
    async repo(owner, repo) {
      const config = readAppConfig();
      const githubInstallationId = await repoInstallation(config, owner, repo);
      if (githubInstallationId === null) return null;
      const token = await installationToken(config, githubInstallationId);
      return {
        githubInstallationId,
        writerLogin: (githubUserId) => writerLogin(token, owner, repo, githubUserId),
        async getPull(prNumber) {
          const pull = await findPull(token, owner, repo, prNumber);
          return pull && pullSnapshot(token, owner, repo, pull);
        },
      };
    },
    async reconcile(pr, budgetMs = SIGNOFF_RECONCILE_MS) {
      const id = await deps.store.enqueueReconcile(pr);
      const run = await runReconcileJobs(deps.store, jobRunner(deps), { ids: [id], limit: 1, budgetMs });
      if (!run.done.includes(id)) throw new Error(`reconcile job ${id} is still queued`);
    },
  };
}

export function aiKeysDeps(): AiKeysDeps {
  const store = ledgerStore();
  return {
    store,
    modelIds: reviewConfig().reviewers.flatMap(candidatesOf),
    operators: parseOperatorInstallations(process.env.LIMPID_OPERATOR_INSTALLATIONS),
    masterKey: masterKey(process.env),
    signer: (request) => requestSigner(request),
    async repo(owner, repo) {
      const config = readAppConfig();
      const githubInstallationId = await repoInstallation(config, owner, repo);
      if (githubInstallationId === null) return null;
      const token = await installationToken(config, githubInstallationId);
      const githubRepoId = await repoId(token, owner, repo);
      if (githubRepoId === null) return null;
      return { githubInstallationId, githubRepoId, isAdmin: async (githubUserId) => (await adminLogin(token, owner, repo, githubUserId)) !== null };
    },
  };
}
