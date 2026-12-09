import { installationToken, publishGateCheck, readAppConfig } from "@/lib/github/app";
import { verifyWebhookSignature } from "@/lib/github/signature";
import { judgeCheckRun, parseTrustedChecks } from "@/lib/gate/spike";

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
  const payload = JSON.parse(rawBody);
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
    if (event.action !== "completed" || run.app?.id === Number(config.appId)) {
      return Response.json({ ok: true, ignored: "not a completed third-party check" });
    }
    const trusted = parseTrustedChecks(process.env.LIMPID_TRUSTED_CHECKS);
    let token: string | null = null;
    for (const pr of run.pull_requests) {
      const verdict = judgeCheckRun(
        { name: run.name, headSha: run.head_sha, conclusion: run.conclusion, producerAppId: run.app?.id ?? null },
        pr.head.sha,
        trusted,
      );
      log({ delivery, eventName, pr: pr.number, check: run.name, verdict: verdict.kind });
      if (verdict.kind === "ignore") continue;
      token ??= await installationToken(config, installationId);
      await publishGateCheck(token, {
        owner: event.repository.owner.login,
        repo: event.repository.name,
        headSha: pr.head.sha,
        conclusion: verdict.kind === "pass" ? "success" : "failure",
        title: verdict.kind === "pass" ? "Fresh evidence passed" : "Evidence failed",
        summary: verdict.summary,
      });
    }
    return Response.json({ ok: true });
  }

  return Response.json({ ok: true, ignored: eventName });
}
