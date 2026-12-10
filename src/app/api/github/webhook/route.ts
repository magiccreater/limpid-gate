import {
  getPull,
  installationToken,
  listCheckRuns,
  openPullsForCommit,
  publishGateCheck,
  readAppConfig,
} from "@/lib/github/app";
import { verifyWebhookSignature } from "@/lib/github/signature";
import { reconcileGate, type GateGitHub } from "@/lib/gate/reconcile";
import { isTrusted, parseTrustedChecks } from "@/lib/gate/spike";

interface RepoRef {
  name: string;
  owner: { login: string };
}

function log(event: Record<string, unknown>) {
  console.log(JSON.stringify({ source: "github-webhook", ...event }));
}

function gateGitHub(token: string, owner: string, repo: string): GateGitHub {
  return {
    async getPull(prNumber) {
      const pull = await getPull(token, owner, repo, prNumber);
      return {
        number: pull.number,
        state: pull.state,
        headSha: pull.head.sha,
        // Compare ids, not names: names change on rename and differ in case.
        // A deleted fork has no head repo; treat it as a fork (fail-closed).
        isFork: pull.head.repo?.id !== pull.base.repo.id,
      };
    },
    async listCheckRuns(sha) {
      const list = await listCheckRuns(token, owner, repo, sha);
      const runs = list.runs.map((r) => ({
        id: r.id,
        name: r.name,
        headSha: r.head_sha,
        status: r.status,
        conclusion: r.conclusion,
        producerAppId: r.app?.id ?? null,
      }));
      return { runs, complete: list.complete, totalCount: list.totalCount };
    },
    async publish(sha, verdict) {
      await publishGateCheck(token, {
        owner,
        repo,
        headSha: sha,
        conclusion: verdict.kind === "pending" ? null : verdict.kind === "pass" ? "success" : "failure",
        title:
          verdict.kind === "pass" ? "Fresh evidence passed" : verdict.kind === "fail" ? "Evidence failed" : "Waiting for fresh evidence",
        summary: verdict.summary,
      });
    },
  };
}

/**
 * Every relevant event triggers the same reconcile step for the affected
 * PRs, so delivery order and duplicate deliveries don't change the outcome.
 */
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const secret = process.env.GITHUB_WEBHOOK_SECRET ?? "";
  if (!verifyWebhookSignature(secret, rawBody, request.headers.get("x-hub-signature-256"))) {
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  const eventName = request.headers.get("x-github-event");
  const delivery = request.headers.get("x-github-delivery");
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "body must be JSON (set the webhook content type to application/json)" }, { status: 400 });
  }
  const installationId: number | undefined = payload.installation?.id;
  const repository: RepoRef | undefined = payload.repository;
  if (!installationId || !repository) return Response.json({ ok: true, ignored: "no installation or repository" });

  const config = readAppConfig();
  const ourAppId = Number(config.appId);
  const trusted = parseTrustedChecks(process.env.LIMPID_TRUSTED_CHECKS);
  const owner = repository.owner.login;
  const repo = repository.name;

  let prNumbers: number[] = [];
  let token: string | null = null;

  if (eventName === "pull_request") {
    if (!["opened", "synchronize", "reopened", "edited"].includes(payload.action)) {
      return Response.json({ ok: true, ignored: payload.action });
    }
    prNumbers = [payload.pull_request.number];
  } else if (eventName === "check_run") {
    const run = payload.check_run;
    // A trusted check starting (including a re-run) or finishing can change the verdict.
    // On "rerequested", GitHub usually still lists the previous run as completed
    // until the new run's "created" event arrives, so that event alone may not
    // flip the gate to pending. We reconcile on all three; "created" does the flip.
    const relevant = ["created", "completed", "rerequested"].includes(payload.action);
    if (!relevant || !isTrusted({ name: run.name, producerAppId: run.app?.id ?? null }, trusted)) {
      return Response.json({ ok: true, ignored: "not a trusted check event" });
    }
    prNumbers = (run.pull_requests ?? []).map((p: { number: number }) => p.number);
    if (prNumbers.length === 0) {
      token = await installationToken(config, installationId);
      prNumbers = await openPullsForCommit(token, owner, repo, run.head_sha);
    }
  } else {
    return Response.json({ ok: true, ignored: eventName });
  }

  token ??= await installationToken(config, installationId);
  const gh = gateGitHub(token, owner, repo);
  for (const prNumber of prNumbers) {
    const result = await reconcileGate(gh, prNumber, trusted, ourAppId);
    log({ delivery, eventName, action: payload.action, ...result });
  }
  return Response.json({ ok: true, prs: prNumbers.length });
}
