import { drainAuth } from "../../../../../lib/server/drain-auth";
import { ledgerStore } from "../../../../../lib/server/deps";

/** Every open PR is checked against GitHub at least this often, as long as the schedule keeps up. */
// Under the hourly schedule's interval, or a PR finished seconds after one run would miss the next.
const RECHECK_AFTER_MS = 50 * 60_000;
/** Per run, so the drains that follow have time to finish them. */
const RECHECK_LIMIT = 5;

/**
 * Queues open PRs that nothing has re-checked for a while (T-023): the server's rules may have changed, or an
 * event may never have arrived. The drain then runs them.
 * `POST` with header `x-limpid-drain-secret: $LIMPID_DRAIN_SECRET`.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = drainAuth(process.env.LIMPID_DRAIN_SECRET, request.headers.get("x-limpid-drain-secret"));
  if (!auth.ok) return Response.json({ error: auth.status === 503 ? "drain is not configured" : "unauthorized" }, { status: auth.status });
  try {
    const queued = await ledgerStore().enqueueRechecks(new Date(Date.now() - RECHECK_AFTER_MS), RECHECK_LIMIT);
    console.log(JSON.stringify({ source: "recheck", queued }));
    return Response.json({ ok: true, queued });
  } catch (e) {
    console.log(JSON.stringify({ source: "recheck", error: e instanceof Error ? e.message : String(e) }));
    return Response.json({ error: "could not queue re-checks" }, { status: 502 });
  }
}
