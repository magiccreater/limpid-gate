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
 *    or repeated run can never replay an old verdict.
 * 4. All jobs done: the delivery is processed (200). Otherwise it is failed
 *    (500), so GitHub's redelivery can repair it, and the queued job is retried
 *    with backoff by the drain endpoint as well.
 */
import type { LedgerStore, PrRef } from "../ledger/store";
import { runReconcileJobs, WEBHOOK_BUDGET_MS, type JobRunner } from "../gate/jobs";
import { reconcileGate, type GateGitHub } from "../gate/reconcile";
import { isTrusted, type TrustedCheck } from "../gate/spike";
import { verifyWebhookSignature } from "./signature";

/** GitHub access for one installation's repo. */
export interface RepoGitHub extends GateGitHub {
  openPullsForCommit(sha: string): Promise<number[]>;
}

export interface WebhookDeps {
  secret: string;
  trusted: TrustedCheck[];
  ourAppId: number;
  store: LedgerStore;
  github(githubInstallationId: number, owner: string, repo: string): Promise<RepoGitHub>;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

const PULL_ACTIONS = ["opened", "synchronize", "reopened", "edited"];
const CHECK_ACTIONS = ["created", "completed", "rerequested"];

/** Runs each job through its own installation's GitHub client. */
export function jobRunner(deps: Pick<WebhookDeps, "github" | "trusted" | "ourAppId">): JobRunner {
  return {
    async run(job) {
      const gh = await deps.github(job.githubInstallationId, job.owner, job.repo);
      const result = await reconcileGate(gh, job.prNumber, deps.trusted, deps.ourAppId);
      if (!result.converged) throw new Error(`reconcile of PR #${job.prNumber} did not converge after ${result.published} publishes`);
    },
  };
}

/** The fields of GitHub's payloads we read; everything else is ignored. */
interface WebhookPayload {
  action?: string;
  installation?: { id?: number };
  repository?: { name: string; owner: { login: string } };
  pull_request?: { number: number };
  check_run?: { name: string; head_sha: string; app?: { id: number } | null; pull_requests?: { number: number }[] };
}

/** The PRs this event may affect, or the reason it is ignored. */
async function affectedPrs(deps: WebhookDeps, eventName: string | null, payload: WebhookPayload): Promise<{ prs: PrRef[] } | { ignored: string }> {
  const installationId = payload.installation?.id;
  const repository = payload.repository;
  if (!installationId || !repository) return { ignored: "no installation or repository" };
  const owner = repository.owner.login;
  const repo = repository.name;
  const ref = (prNumber: number): PrRef => ({ githubInstallationId: installationId, owner, repo, prNumber });

  if (eventName === "pull_request") {
    if (!payload.action || !PULL_ACTIONS.includes(payload.action)) return { ignored: payload.action ?? "no action" };
    if (!payload.pull_request) return { ignored: "no pull_request" };
    return { prs: [ref(payload.pull_request.number)] };
  }
  if (eventName === "check_run") {
    const run = payload.check_run;
    if (!run) return { ignored: "no check_run" };
    // On "rerequested", GitHub usually still lists the previous run as completed until
    // the new run's "created" event arrives; we reconcile on all three, "created" flips it.
    if (!payload.action || !CHECK_ACTIONS.includes(payload.action) || !isTrusted({ name: run.name, producerAppId: run.app?.id ?? null }, deps.trusted)) {
      return { ignored: "not a trusted check event" };
    }
    let numbers = (run.pull_requests ?? []).map((p) => p.number);
    if (numbers.length === 0) numbers = await (await deps.github(installationId, owner, repo)).openPullsForCommit(run.head_sha);
    return { prs: numbers.map(ref) };
  }
  return { ignored: eventName ?? "no event" };
}

/**
 * Waits, until the deadline, for jobs another runner is holding. A job can only
 * finish "done" under a lease taken after our enqueue (enqueueing resets any
 * older lease), so "done" means a run that started after our event covered it.
 */
async function waitForJobs(store: LedgerStore, ids: number[], deadline: number, now: () => Date): Promise<number[]> {
  let open = ids;
  while (open.length > 0) {
    const statuses = await Promise.all(open.map((id) => store.jobStatus(id)));
    open = open.filter((_, i) => statuses[i] !== "done");
    if (open.length === 0 || now().getTime() >= deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return open;
}

export async function handleWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  const now = deps.now ?? (() => new Date());
  const deadline = now().getTime() + WEBHOOK_BUDGET_MS;
  const log = deps.log ?? ((e) => console.log(JSON.stringify({ source: "github-webhook", ...e })));
  const rawBody = await request.text();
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
    claim = await deps.store.claimDelivery(delivery, eventName ?? "unknown");
  } catch (e) {
    log({ delivery, eventName, stage: "claim", error: e instanceof Error ? e.message : String(e) });
    return Response.json({ error: "ledger unavailable; GitHub can redeliver this delivery" }, { status: 500 });
  }
  if (claim.kind === "duplicate") {
    log({ delivery, eventName, duplicate: true });
    return Response.json({ ok: true, duplicate: true });
  }

  let body: Record<string, unknown>;
  try {
    const affected = await affectedPrs(deps, eventName, payload);
    if ("ignored" in affected) {
      body = { ok: true, ignored: affected.ignored };
    } else {
      const ids: number[] = [];
      for (const pr of affected.prs) ids.push(await deps.store.enqueueReconcile(pr));
      const run = await runReconcileJobs(deps.store, jobRunner(deps), {
        ids,
        limit: ids.length,
        now,
        budgetMs: Math.max(0, deadline - now().getTime()),
      });
      // A job another delivery is running right now (a burst on one push) counts once that run is done.
      const notOurs = ids.filter((id) => !run.done.includes(id) && !run.retried.includes(id) && !run.dead.includes(id));
      const waiting = notOurs.length ? await waitForJobs(deps.store, notOurs, deadline, now) : [];
      const covered = notOurs.filter((id) => !waiting.includes(id));
      if (covered.length) log({ delivery, eventName, coveredByConcurrentRun: covered });
      const unfinished = ids.filter((id) => run.retried.includes(id) || run.dead.includes(id) || waiting.includes(id));
      if (unfinished.length > 0) {
        throw new Error(`reconcile jobs ${unfinished.join(", ")} not done (retried ${run.retried.length}, dead ${run.dead.length}, skipped ${run.skipped.length})`);
      }
      body = { ok: true, prs: affected.prs.length, jobs: ids };
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    try {
      await deps.store.finishDelivery(delivery, { ok: false, error });
    } catch (e2) {
      log({ delivery, eventName, stage: "finish-failed", error, finishError: e2 instanceof Error ? e2.message : String(e2) });
    }
    log({ delivery, eventName, attempts: claim.attempts, error });
    return Response.json({ error: "processing failed; GitHub can redeliver this delivery" }, { status: 500 });
  }

  try {
    await deps.store.finishDelivery(delivery, { ok: true });
  } catch (e) {
    // The work is done; the delivery stays "received", so a redelivery just reconciles again.
    log({ delivery, eventName, stage: "finish-ok", error: e instanceof Error ? e.message : String(e) });
  }
  log({ delivery, eventName, action: payload.action, attempts: claim.attempts, ...body });
  return Response.json(body);
}
