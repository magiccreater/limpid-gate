import { redeliverFailed } from "../../../../../lib/github/redeliver";
import { drainAuth } from "../../../../../lib/server/drain-auth";
import { deliveryApi } from "../../../../../lib/server/deps";

/** Whole-request limit; every GitHub call has its own shorter one too. */
const BUDGET_MS = 40_000;

/**
 * Asks GitHub to send failed webhook deliveries again (T-023). Separate from
 * the drain, so a webhook starting the drain doesn't also list deliveries.
 * `POST` with header `x-limpid-drain-secret: $LIMPID_DRAIN_SECRET`.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = drainAuth(process.env.LIMPID_DRAIN_SECRET, request.headers.get("x-limpid-drain-secret"));
  if (!auth.ok) return Response.json({ error: auth.status === 503 ? "drain is not configured" : "unauthorized" }, { status: auth.status });
  try {
    const result = await redeliverFailed(deliveryApi(), new Date(), AbortSignal.timeout(BUDGET_MS));
    console.log(JSON.stringify({ source: "redeliver", ...result }));
    return Response.json({ ok: result.errors.length === 0, ...result }, { status: result.errors.length === 0 ? 200 : 502 });
  } catch (e) {
    console.log(JSON.stringify({ source: "redeliver", error: e instanceof Error ? e.message : String(e) }));
    return Response.json({ error: "could not read webhook deliveries" }, { status: 502 });
  }
}
