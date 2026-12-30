/**
 * Real dependencies for the webhook and the outbox drain, built from the
 * environment. Server-only (import it only from route handlers): the ledger
 * client is service_role (SigV4) and bypasses RLS.
 */
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { compareDiff, findPull, getPull, installationToken, listAppDeliveries, listCheckRuns, openPullsForCommit, publishGateCheck, readAppConfig, readBranchFile, redeliverAppDelivery, repoInstallation, writerLogin, type ApiPull } from "../github/app";
import type { DeliveryApi } from "../github/redeliver";
import { jobRunner, type RepoGitHub, type WebhookDeps } from "../github/webhook-handler";
import { runReconcileJobs } from "../gate/jobs";
import type { PullSnapshot } from "../gate/reconcile";
import { MAX_POLICY_BYTES, parseRepoPolicy, POLICY_FILE } from "../gate/repo-policy";
import { parseTrustedChecks } from "../gate/spike";
import { PostgresLedgerStore } from "../ledger/store";
import { parseReviewerIds, resolveReviewers } from "../review/allowlist";
import { bedrockClient, bedrockReviewModel, type ConverseClient } from "../review/bedrock";
import { parsePriceTable } from "../review/cost";
import { hostedReviewModel, hostedServiceOf } from "../review/hosted";
import type { ReviewConfig } from "../review/jobs";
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
 */
export function reviewConfig(
  env: Record<string, string | undefined> = process.env,
  makeClient: (region: string) => ConverseClient = bedrockClient,
): ReviewConfig {
  const prices = parsePriceTable(env.LIMPID_MODEL_PRICES);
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

function repoGitHub(token: string, owner: string, repo: string): RepoGitHub {
  return {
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
  const tokens = new Map<number, Promise<string>>();
  return {
    secret: process.env.GITHUB_WEBHOOK_SECRET ?? "",
    trusted: parseTrustedChecks(process.env.LIMPID_TRUSTED_CHECKS),
    ourAppId: Number(config.appId),
    store: ledgerStore(),
    reviews: reviewConfig(),
    kickDrain,
    async github(githubInstallationId, owner, repo, signal) {
      if (!tokens.has(githubInstallationId)) {
        const token = installationToken(config, githubInstallationId, signal);
        // Don't keep a failed or cancelled fetch: the next caller asks GitHub again.
        token.catch(() => tokens.delete(githubInstallationId));
        tokens.set(githubInstallationId, token);
      }
      return repoGitHub(await tokens.get(githubInstallationId)!, owner, repo);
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
