/**
 * Real dependencies for the webhook and the outbox drain, built from the
 * environment. Server-only (import it only from route handlers): the ledger
 * client is service_role (SigV4) and bypasses RLS.
 */
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { getPull, installationToken, listCheckRuns, openPullsForCommit, publishGateCheck, readAppConfig } from "../github/app";
import type { RepoGitHub, WebhookDeps } from "../github/webhook-handler";
import { parseTrustedChecks } from "../gate/spike";
import { PostgresLedgerStore } from "../ledger/store";

let store: PostgresLedgerStore | null = null;

/** The service_role ledger store. Locally the SDK signs with placeholder credentials. */
export function ledgerStore(): PostgresLedgerStore {
  if (store) return store;
  const url = process.env.AMPLIFY_BACKEND_URL;
  if (!url) throw new Error("AMPLIFY_BACKEND_URL must be set (Amplify injects it on deploy; `aws amplifygen3 local run` locally)");
  store = new PostgresLedgerStore(createClient(url, { awsCredentialsProvider: fromNodeProviderChain() }));
  return store;
}

function repoGitHub(token: string, owner: string, repo: string): RepoGitHub {
  return {
    async getPull(prNumber, signal) {
      const pull = await getPull(token, owner, repo, prNumber, signal);
      return {
        number: pull.number,
        state: pull.state,
        headSha: pull.head.sha,
        // Compare ids, not names: names change on rename and differ in case.
        // A deleted fork has no head repo; treat it as a fork (fail-closed).
        isFork: pull.head.repo?.id !== pull.base.repo.id,
        baseSha: pull.base.sha,
        baseRepoId: pull.base.repo.id,
      };
    },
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
      }));
      return { runs, complete: list.complete, totalCount: list.totalCount };
    },
    openPullsForCommit: (sha, signal) => openPullsForCommit(token, owner, repo, sha, signal),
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

export function webhookDeps(): WebhookDeps {
  const config = readAppConfig();
  const tokens = new Map<number, Promise<string>>();
  return {
    secret: process.env.GITHUB_WEBHOOK_SECRET ?? "",
    trusted: parseTrustedChecks(process.env.LIMPID_TRUSTED_CHECKS),
    ourAppId: Number(config.appId),
    store: ledgerStore(),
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
