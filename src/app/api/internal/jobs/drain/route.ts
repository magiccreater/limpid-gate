import { runReconcileJobs } from "../../../../../lib/gate/jobs";
import { runReviewJobs } from "../../../../../lib/review/jobs";
import { jobRunner } from "../../../../../lib/github/webhook-handler";
import { drainAuth } from "../../../../../lib/server/drain-auth";
import { webhookDeps } from "../../../../../lib/server/deps";

/**
 * Runs due jobs: one review job (scan and model reviews, T-008b), then the
 * reconcile jobs, which publish the gate. The webhook starts it when a review
 * is queued; the scheduled workflow (.github/workflows/recover.yml) retries what a failed request left behind:
 * `POST` with header `x-limpid-drain-secret: $LIMPID_DRAIN_SECRET` to /api/internal/jobs/drain.
 * Everything finishes inside Gen 3's 60 s request limit.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = drainAuth(process.env.LIMPID_DRAIN_SECRET, request.headers.get("x-limpid-drain-secret"));
  if (!auth.ok) return Response.json({ error: auth.status === 503 ? "drain is not configured" : "unauthorized" }, { status: auth.status });
  const deps = webhookDeps();
  const reviews = deps.reviews && deps.reviews.reviewers.length > 0 ? await runReviewJobs({ store: deps.store, github: deps.github, reviews: deps.reviews }) : null;
  const result = await runReconcileJobs(deps.store, jobRunner(deps), { limit: 20 });
  console.log(JSON.stringify({ source: "drain", reviews, ...result }));
  return Response.json({ ok: true, reviews, ...result });
}
