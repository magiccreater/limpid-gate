/**
 * The GitHub webhook, with its dependencies injected (T-006).
 *
 * 1. Verify the signature.
 * 2. Claim the delivery in the ledger BEFORE any other work. A delivery already
 *    processed is a duplicate and does nothing. One seen but not finished (a
 *    crash, a failure, or GitHub's redelivery, which keeps the delivery id) is
 *    processed again.
 * 3. Queue one reconcile job per affected PR, then run just those jobs. A job
 *    reads GitHub's current state and publishes if it disagrees, so a delayed
 *    or repeated run can never replay an old verdict. A job another delivery
 *    is running is left to that runner; because our enqueue marked it to run
 *    again, it only reaches "done" after a run that started after our event.
 * 4. All jobs done: the delivery is processed (200). Otherwise it is failed
 *    (500), so GitHub's redelivery can repair it, and the queued job is retried
 *    with backoff by the drain endpoint as well.
 */
import type { LedgerStore, PrRef } from "../ledger/store";
import { beforeDeadline, runReconcileJobs, JobDeadlineError, WEBHOOK_BUDGET_MS, WEBHOOK_FINISH_RESERVE_MS, type JobRunner } from "../gate/jobs";
import { reconcileGate, type GateGitHub } from "../gate/reconcile";
import { ledgerDecider } from "../gate/ledger-decider";
import { policyFromConfig } from "../gate/policy";
import type { GatePolicy } from "../contracts";
import { candidatesOf } from "../review/types";
import type { ReviewConfig } from "../review/jobs";
import { GITHUB_ACTIONS_APP_ID } from "../gate/repo-policy";
import { isTrusted, type TrustedCheck } from "../gate/spike";
import { verifyWebhookSignature } from "./signature";

/** GitHub access for one installation's repo. */

/** The gate policy the webhook and the jobs route judge by: bound to the configured reviewer models. */
export function gatePolicyFor(trusted: WebhookDeps["trusted"], reviews?: ReviewConfig): GatePolicy {
  const policy = policyFromConfig(trusted, reviews?.reviewers.length ?? 0, reviews?.reviewers.flatMap(candidatesOf));
  return policy.minModelFamilies > 0 ? { ...policy, authorFamily: null } : policy;
}

export interface RepoGitHub extends GateGitHub {
  openPullsForCommit(sha: string, signal?: AbortSignal): Promise<number[]>;
  /** The base...head diff, or null when it's too large for GitHub to give or for us to review (T-008b). */
  compareDiff?(base: string, head: string, signal?: AbortSignal): Promise<string | null>;
  /** The App's installation the repository is under now, or null (T-029). */
  installation?(signal?: AbortSignal): Promise<number | null>;
}

export interface WebhookDeps {
  secret: string;
  trusted: TrustedCheck[];
  ourAppId: number;
  store: LedgerStore;
  /** May fetch an installation token; `signal` cancels that call. */
  github(githubInstallationId: number, owner: string, repo: string, signal?: AbortSignal): Promise<RepoGitHub>;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
  /** Model reviews (T-008b). Absent or with no reviewers: the gate needs no reviews. */
  reviews?: ReviewConfig;
  /** Starts the jobs route without waiting for it (reviews run there, outside the webhook's budget). */
  kickDrain?: (origin: string) => Promise<void>;
}

const PULL_ACTIONS = ["opened", "synchronize", "reopened", "edited"];
const CHECK_ACTIONS = ["created", "completed", "rerequested"];

/** Runs each job through its own installation's GitHub client. */
export function jobRunner(deps: Pick<WebhookDeps, "github" | "trusted" | "ourAppId" | "store" | "reviews">, onReviewQueued?: () => void): JobRunner {
  return {
    async run(job, ctx) {
      const gh = await deps.github(job.githubInstallationId, job.owner, job.repo, ctx.signal);
      const decide = ledgerDecider(deps.store, job, gatePolicyFor(deps.trusted, deps.reviews), onReviewQueued);
      const result = await reconcileGate(gh, job.prNumber, decide, deps.ourAppId, undefined, ctx);
      if (!result.converged) throw new Error(`reconcile of PR #${job.prNumber} did not converge after ${result.published} publishes`);
      if (result.closedInRepoId !== undefined) {
        // Like every ledger write: a run past its lease must not undo what a later run saw (the PR reopened).
        ctx.signal.throwIfAborted();
        ctx.assertCanPublish();
        await deps.store.closePull(job.githubInstallationId, result.closedInRepoId, job.prNumber);
      }
    },
  };
}

/** The fields of GitHub's payloads we read; everything else is ignored. */
interface WebhookPayload {
  action?: string;
  installation?: { id?: number };
  repository?: { id?: number; name: string; owner: { login: string } };
  repositories_removed?: { id?: number }[];
  pull_request?: { number: number };
  check_run?: { name: string; head_sha: string; app?: { id: number } | null; pull_requests?: { number: number }[] };
}

/** The PRs this event may affect, or the reason it is ignored. */
async function affectedPrs(
  deps: WebhookDeps,
  eventName: string | null,
  payload: WebhookPayload,
  signal: AbortSignal,
): Promise<{ prs: PrRef[] } | { ignored: string }> {
  const installationId = payload.installation?.id;
  const repository = payload.repository;
  if (eventName === "installation" && payload.action === "deleted" && installationId) {
    // The App was uninstalled, and GitHub never uses the id again. The ledger keeps its history.
    await deps.store.deleteInstallationKeys(installationId);
    return { ignored: "installation deleted; its AI keys are gone" };
  }
  if (eventName === "installation_repositories" && payload.action === "removed" && installationId) {
    // Nobody can see or delete these keys on the settings page any more.
    const ids = (payload.repositories_removed ?? []).flatMap((r) => (r.id ? [r.id] : []));
    await deps.store.deleteInstallationKeys(installationId, ids);
    return { ignored: "repositories removed; their AI keys are gone" };
  }
  if (!installationId || !repository) return { ignored: "no installation or repository" };
  const owner = repository.owner.login;
  const repo = repository.name;
  const ref = (prNumber: number): PrRef => ({ githubInstallationId: installationId, owner, repo, prNumber });

  if (eventName === "pull_request") {
    if (!payload.action || !PULL_ACTIONS.includes(payload.action)) return { ignored: payload.action ?? "no action" };
    if (!payload.pull_request) return { ignored: "no pull_request" };
    // We ignore "closed" events, so this may be the first we hear of it. A review that ended without a final answer
    // gets another try when the reconcile below sees the PR open.
    if (payload.action === "reopened" && repository.id) await deps.store.requeueOnOpen(installationId, repository.id, payload.pull_request.number);
    return { prs: [ref(payload.pull_request.number)] };
  }
  if (eventName === "check_run") {
    const run = payload.check_run;
    if (!run) return { ignored: "no check_run" };
    // On "rerequested", GitHub usually still lists the previous run as completed until
    // the new run's "created" event arrives; we reconcile on all three, "created" flips it.
    // `.limpid.yml` can require any GitHub Actions check, so every Actions run may matter. The policy decides later.
    const relevant = run.app?.id === GITHUB_ACTIONS_APP_ID || isTrusted({ name: run.name, producerAppId: run.app?.id ?? null }, deps.trusted);
    if (!payload.action || !CHECK_ACTIONS.includes(payload.action) || !relevant) {
      return { ignored: "not a trusted check event" };
    }
    let numbers = (run.pull_requests ?? []).map((p) => p.number);
    if (numbers.length === 0) numbers = await (await deps.github(installationId, owner, repo, signal)).openPullsForCommit(run.head_sha, signal);
    return { prs: numbers.map(ref) };
  }
  return { ignored: eventName ?? "no event" };
}

/** Pause between passes while another runner holds a job. */
const POLL_MS = 200;
/** Most passes over a delivery's jobs: enough to poll for the whole budget, so the deadline ends the loop. */
const MAX_PASSES = Math.ceil(WEBHOOK_BUDGET_MS / POLL_MS) + 1;

/**
 * Runs the delivery's jobs until each is done, failed or the deadline passes.
 * A job another runner holds is polled; once that run finishes, the job is
 * either done (that run started after our enqueue) or due again (it was marked
 * to rerun), and the next pass runs it here.
 */
async function settleJobs(deps: WebhookDeps, ids: number[], deadline: number, now: () => Date, onReviewQueued: () => void) {
  const open = new Set(ids);
  const failed = { retried: [] as number[], dead: [] as number[] };
  const covered: number[] = [];
  for (let pass = 0; pass < MAX_PASSES && open.size > 0; pass++) {
    const budgetMs = deadline - now().getTime();
    if (budgetMs <= 0) break;
    const run = await runReconcileJobs(deps.store, jobRunner(deps, onReviewQueued), { ids: [...open], limit: open.size, now, budgetMs });
    for (const id of [...run.done, ...run.retried, ...run.dead]) open.delete(id);
    failed.retried.push(...run.retried);
    failed.dead.push(...run.dead);
    const ranHere = new Set([...run.done, ...run.retried, ...run.dead, ...run.rerun]);
    const elsewhere = [...open].filter((id) => !ranHere.has(id));
    const statuses = await Promise.all(elsewhere.map((id) => deps.store.jobStatus(id)));
    elsewhere.forEach((id, i) => {
      if (statuses[i] === "done") covered.push(id);
      else if (statuses[i] === "dead") failed.dead.push(id);
      else return;
      open.delete(id);
    });
    // Nothing ran here this pass: another runner holds the rest, so wait a little.
    if (open.size > 0 && run.rerun.length === 0 && now().getTime() < deadline) await new Promise((r) => setTimeout(r, Math.min(POLL_MS, deadline - now().getTime())));
  }
  return { open: [...open], covered, ...failed };
}

/**
 * Answers within WEBHOOK_BUDGET_MS of the request's arrival, whatever hangs:
 * every ledger and GitHub await is bounded by one deadline, GitHub calls are
 * cancelled at it, and the last WEBHOOK_FINISH_RESERVE_MS is kept for
 * recording the outcome. Work cut off by the deadline answers 500, so GitHub
 * can redeliver and the drain retries the queued job.
 */
export async function handleWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  const now = deps.now ?? (() => new Date());
  const hardDeadline = now().getTime() + WEBHOOK_BUDGET_MS;
  const deadline = hardDeadline - WEBHOOK_FINISH_RESERVE_MS;
  const controller = new AbortController();
  const abortTimer = setTimeout(
    () => controller.abort(new JobDeadlineError("webhook budget spent")),
    Math.max(0, deadline - now().getTime()),
  );
  try {
    return await processWebhook(request, deps, { now, deadline, hardDeadline, signal: controller.signal });
  } finally {
    clearTimeout(abortTimer);
    controller.abort(new JobDeadlineError("webhook answered"));
  }
}

async function processWebhook(
  request: Request,
  deps: WebhookDeps,
  limits: { now: () => Date; deadline: number; hardDeadline: number; signal: AbortSignal },
): Promise<Response> {
  const { now, deadline, hardDeadline, signal } = limits;
  const bounded = <T>(work: Promise<T>, what: string, until = deadline) => beforeDeadline(work, until, what, now);
  const log = deps.log ?? ((e) => console.log(JSON.stringify({ source: "github-webhook", ...e })));
  const rawBody = await bounded(request.text(), "read request body");
  if (!verifyWebhookSignature(deps.secret, rawBody, request.headers.get("x-hub-signature-256"))) {
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }
  const delivery = request.headers.get("x-github-delivery");
  const eventName = request.headers.get("x-github-event");
  if (!delivery) return Response.json({ error: "missing X-GitHub-Delivery" }, { status: 400 });

  let payload: WebhookPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "body must be JSON (set the webhook content type to application/json)" }, { status: 400 });
  }

  let claim;
  try {
    claim = await bounded(deps.store.claimDelivery(delivery, eventName ?? "unknown"), "claim delivery");
  } catch (e) {
    log({ delivery, eventName, stage: "claim", error: e instanceof Error ? e.message : String(e) });
    return Response.json({ error: "ledger unavailable; GitHub can redeliver this delivery" }, { status: 500 });
  }
  if (claim.kind === "duplicate") {
    log({ delivery, eventName, duplicate: true });
    return Response.json({ ok: true, duplicate: true });
  }

  // Without AI reviewers, only a repository whose policy file turns on a scan has work for the jobs route.
  let startJobs = (deps.reviews?.reviewers.length ?? 0) > 0;
  let body: Record<string, unknown>;
  try {
    const affected = await bounded(affectedPrs(deps, eventName, payload, signal), "find affected PRs");
    if ("ignored" in affected) {
      body = { ok: true, ignored: affected.ignored };
    } else {
      const ids: number[] = [];
      for (const pr of affected.prs) ids.push(await bounded(deps.store.enqueueReconcile(pr), "enqueue reconcile"));
      const settled = await bounded(settleJobs(deps, ids, deadline, now, () => (startJobs = true)), "run reconcile jobs");
      // A job another delivery was running (a burst on one push) counts once a run after our event is done.
      if (settled.covered.length) log({ delivery, eventName, coveredByConcurrentRun: settled.covered });
      const unfinished = [...settled.retried, ...settled.dead, ...settled.open];
      if (unfinished.length > 0) {
        throw new Error(`reconcile jobs ${unfinished.join(", ")} not done (retried ${settled.retried.length}, dead ${settled.dead.length}, open ${settled.open.length})`);
      }
      body = { ok: true, prs: affected.prs.length, jobs: ids };
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    try {
      await bounded(deps.store.finishDelivery(delivery, { ok: false, error }), "record failed delivery", hardDeadline);
    } catch (e2) {
      log({ delivery, eventName, stage: "finish-failed", error, finishError: e2 instanceof Error ? e2.message : String(e2) });
    }
    log({ delivery, eventName, attempts: claim.attempts, error });
    return Response.json({ error: "processing failed; GitHub can redeliver this delivery" }, { status: 500 });
  }

  try {
    await bounded(deps.store.finishDelivery(delivery, { ok: true }), "record processed delivery", hardDeadline);
  } catch (e) {
    // The work is done; the delivery stays "received", so a redelivery just reconciles again.
    log({ delivery, eventName, stage: "finish-ok", error: e instanceof Error ? e.message : String(e) });
  }
  // Scans and reviews run in the jobs route, in their own request; start it without waiting for it to finish.
  if (deps.kickDrain && startJobs) {
    try {
      await bounded(deps.kickDrain(new URL(request.url).origin), "start the jobs route", hardDeadline);
    } catch (e) {
      log({ delivery, eventName, stage: "kick-drain", error: e instanceof Error ? e.message : String(e) });
    }
  }
  log({ delivery, eventName, action: payload.action, attempts: claim.attempts, ...body });
  return Response.json(body);
}
