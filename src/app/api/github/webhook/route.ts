import {
  currentPullHeadSha,
  installationToken,
  listCheckRuns,
  publishGateCheck,
  readAppConfig,
} from "@/lib/github/app";
import { verifyWebhookSignature } from "@/lib/github/signature";
import { decideGate, isTrusted, parseTrustedChecks } from "@/lib/gate/spike";

interface RepoRef {
  name: string;
  owner: { login: string };
}

interface PullRequestEvent {
  action: string;
  installation?: { id: number };
  repository: RepoRef;
  pull_request: { number: number; head: { sha: string } };
}

interface CheckRunEvent {
  action: string;
  installation?: { id: number };
  repository: RepoRef;
  check_run: {
    name: string;
    head_sha: string;
    conclusion: string | null;
    app: { id: number } | null;
    pull_requests: { number: number; head: { sha: string } }[];
  };
}

function log(event: Record<string, unknown>) {
  console.log(JSON.stringify({ source: "github-webhook", ...event }));
}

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
  if (!installationId) return Response.json({ ok: true, ignored: "no installation" });

  const config = readAppConfig();

  if (eventName === "pull_request") {
    const event = payload as PullRequestEvent;
    if (!["opened", "synchronize", "reopened"].includes(event.action)) {
      return Response.json({ ok: true, ignored: event.action });
    }
    const token = await installationToken(config, installationId);
    await publishGateCheck(token, {
      owner: event.repository.owner.login,
      repo: event.repository.name,
      headSha: event.pull_request.head.sha,
      conclusion: null,
      title: "Waiting for fresh evidence",
      summary: `New revision ${event.pull_request.head.sha.slice(0, 7)}. Earlier evidence no longer counts.`,
    });
    log({ delivery, eventName, action: event.action, pr: event.pull_request.number, verdict: "pending" });
    return Response.json({ ok: true });
  }

  if (eventName === "check_run") {
    const event = payload as CheckRunEvent;
    const run = event.check_run;
    const trusted = parseTrustedChecks(process.env.LIMPID_TRUSTED_CHECKS);
    if (event.action !== "completed" || !isTrusted({ name: run.name, producerAppId: run.app?.id ?? null }, trusted)) {
      return Response.json({ ok: true, ignored: "not a completed trusted check" });
    }
    const owner = event.repository.owner.login;
    const repo = event.repository.name;
    const token = await installationToken(config, installationId);
    // Fork PRs arrive with an empty pull_requests list: the gate then stays
    // pending (fail-closed). The ledger design handles them properly.
    for (const pr of run.pull_requests) {
      // Judge the PR's head as GitHub reports it now, not the webhook snapshot,
      // and decide from ALL trusted checks on that commit.
      const headSha = await currentPullHeadSha(token, owner, repo, pr.number);
      const runs = (await listCheckRuns(token, owner, repo, headSha)).map((r) => ({
        id: r.id,
        name: r.name,
        headSha: r.head_sha,
        status: r.status,
        conclusion: r.conclusion,
        producerAppId: r.app?.id ?? null,
      }));
      const verdict = decideGate(headSha, runs, trusted);
      log({ delivery, eventName, pr: pr.number, check: run.name, verdict: verdict.kind });
      await publishGateCheck(token, {
        owner,
        repo,
        headSha,
        conclusion: verdict.kind === "pending" ? null : verdict.kind === "pass" ? "success" : "failure",
        title:
          verdict.kind === "pass" ? "Fresh evidence passed" : verdict.kind === "fail" ? "Evidence failed" : "Waiting for fresh evidence",
        summary: verdict.summary,
      });
    }
    return Response.json({ ok: true });
  }

  return Response.json({ ok: true, ignored: eventName });
}
