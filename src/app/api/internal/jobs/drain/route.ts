import { runReconcileJobs } from "../../../../../lib/gate/jobs";
import { jobRunner } from "../../../../../lib/github/webhook-handler";
import { drainAuth } from "../../../../../lib/server/drain-auth";
import { webhookDeps } from "../../../../../lib/server/deps";

/**
 * Runs due reconcile jobs that a failed or crashed request left behind. Meant
 * for a scheduled job: `POST` with header `x-limpid-drain-secret: $LIMPID_DRAIN_SECRET` to /api/internal/jobs/drain.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = drainAuth(process.env.LIMPID_DRAIN_SECRET, request.headers.get("x-limpid-drain-secret"));
  if (!auth.ok) return Response.json({ error: auth.status === 503 ? "drain is not configured" : "unauthorized" }, { status: auth.status });
  const deps = webhookDeps();
  const result = await runReconcileJobs(deps.store, jobRunner(deps), { limit: 20 });
  return Response.json({ ok: true, ...result });
}
