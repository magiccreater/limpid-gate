/**
 * The GitHub webhook, with its dependencies injected (T-006).
 *
 * 1. Verify the signature.
 * 2. Claim the delivery in the ledger BEFORE any other work. A delivery already
 *    processed is a duplicate and does nothing. One seen but not finished (a
 *    crash, a failure, or GitHub's redelivery, which keeps the delivery id) is
 *    processed again: reconciling is idempotent.
 * 3. Reconcile the affected PRs. Publishing goes through the outbox: the
 *    verdict is queued, then the due rows are drained, each re-checked against
 *    the PR's current head before it is sent.
 * 4. Mark the delivery processed, or failed with the error (and answer 500).
 */
import type { LedgerStore, OutboxRow, Verdict } from "../ledger/store";
import { drainOutbox, type OutboxSender } from "../gate/outbox";
import { reconcileGate, type GateGitHub } from "../gate/reconcile";
import { isTrusted, type SpikeVerdict, type TrustedCheck } from "../gate/spike";
import { verifyWebhookSignature } from "./signature";

/** GitHub access for one installation's repo; `publishCheck` is used only by the outbox sender. */
export interface RepoGitHub extends Omit<GateGitHub, "publish"> {
  openPullsForCommit(sha: string): Promise<number[]>;
  publishCheck(sha: string, check: { verdict: Verdict; title: string; summary: string }): Promise<void>;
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

const TITLES: Record<Verdict, string> = {
  pass: "Fresh evidence passed",
  fail: "Evidence failed",
  pending: "Waiting for fresh evidence",
};

const PULL_ACTIONS = ["opened", "synchronize", "reopened", "edited"];
const CHECK_ACTIONS = ["created", "completed", "rerequested"];

/** Sends outbox rows through each row's own installation; one GitHub client per repo per drain. */
export function outboxSender(deps: Pick<WebhookDeps, "github">): OutboxSender {
  const clients = new Map<string, Promise<RepoGitHub>>();
  const client = (row: OutboxRow) => {
    const key = `${row.githubInstallationId}/${row.owner}/${row.repo}`;
    if (!clients.has(key)) clients.set(key, deps.github(row.githubInstallationId, row.owner, row.repo));
    return clients.get(key)!;
  };
  return {
    async currentHead(row) {
      const pull = await (await client(row)).getPull(row.prNumber);
      return pull.state === "open" ? pull.headSha : null;
    },
    async send(row) {
      await (await client(row)).publishCheck(row.headSha, { verdict: row.verdict, title: row.title, summary: row.summary });
    },
  };
}

type Outcome = { status: number; body: Record<string, unknown> };

/** The fields of GitHub's payloads we read; everything else is ignored. */
interface WebhookPayload {
  action?: string;
  installation?: { id?: number };
  repository?: { name: string; owner: { login: string } };
  pull_request?: { number: number };
  check_run?: { name: string; head_sha: string; app?: { id: number } | null; pull_requests?: { number: number }[] };
}

async function process(deps: WebhookDeps, eventName: string | null, payload: WebhookPayload): Promise<Outcome> {
  const installationId: number | undefined = payload.installation?.id;
  const repository = payload.repository;
  if (!installationId || !repository) return { status: 200, body: { ok: true, ignored: "no installation or repository" } };
  const owner = repository.owner.login;
  const repo = repository.name;

  let prNumbers: number[] = [];
  let gh: RepoGitHub | null = null;
  if (eventName === "pull_request") {
    if (!payload.action || !PULL_ACTIONS.includes(payload.action)) return { status: 200, body: { ok: true, ignored: payload.action ?? "no action" } };
    if (!payload.pull_request) return { status: 200, body: { ok: true, ignored: "no pull_request" } };
    prNumbers = [payload.pull_request.number];
  } else if (eventName === "check_run") {
    const run = payload.check_run;
    if (!run) return { status: 200, body: { ok: true, ignored: "no check_run" } };
    // On "rerequested", GitHub usually still lists the previous run as completed until
    // the new run's "created" event arrives; we reconcile on all three, "created" flips it.
    if (!payload.action || !CHECK_ACTIONS.includes(payload.action) || !isTrusted({ name: run.name, producerAppId: run.app?.id ?? null }, deps.trusted)) {
      return { status: 200, body: { ok: true, ignored: "not a trusted check event" } };
    }
    prNumbers = (run.pull_requests ?? []).map((p) => p.number);
    if (prNumbers.length === 0) {
      gh = await deps.github(installationId, owner, repo);
      prNumbers = await gh.openPullsForCommit(run.head_sha);
    }
  } else {
    return { status: 200, body: { ok: true, ignored: eventName } };
  }

  gh ??= await deps.github(installationId, owner, repo);
  let currentPr = 0;
  // Each due row is checked and sent through its own installation and repo, not this request's.
  const sender = outboxSender(deps);
  const gate: GateGitHub = {
    getPull: (n) => gh!.getPull(n),
    listCheckRuns: (sha) => gh!.listCheckRuns(sha),
    async publish(sha: string, verdict: SpikeVerdict) {
      const id = await deps.store.enqueuePublish({
        githubInstallationId: installationId,
        owner,
        repo,
        prNumber: currentPr,
        headSha: sha,
        verdict: verdict.kind,
        title: TITLES[verdict.kind],
        summary: verdict.summary,
      });
      const drained = await drainOutbox(deps.store, sender, { now: deps.now });
      return drained.sent.includes(id) || drained.superseded.includes(id);
    },
  };

  const results = [];
  for (const prNumber of prNumbers) {
    currentPr = prNumber;
    results.push(await reconcileGate(gate, prNumber, deps.trusted, deps.ourAppId));
  }
  return { status: 200, body: { ok: true, prs: prNumbers.length, results } };
}

export async function handleWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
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

  const claim = await deps.store.claimDelivery(delivery, eventName ?? "unknown");
  if (claim.kind === "duplicate") {
    log({ delivery, eventName, duplicate: true });
    return Response.json({ ok: true, duplicate: true });
  }

  try {
    const outcome = await process(deps, eventName, payload);
    await deps.store.finishDelivery(delivery, { ok: true });
    log({ delivery, eventName, action: payload.action, attempts: claim.attempts, ...outcome.body });
    return Response.json(outcome.body, { status: outcome.status });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await deps.store.finishDelivery(delivery, { ok: false, error });
    log({ delivery, eventName, attempts: claim.attempts, error });
    return Response.json({ error: "processing failed; GitHub can redeliver this delivery" }, { status: 500 });
  }
}
