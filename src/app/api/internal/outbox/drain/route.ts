import { drainOutbox } from "@/lib/gate/outbox";
import { outboxSender } from "@/lib/github/webhook-handler";
import { drainAuth } from "@/lib/server/drain-auth";
import { webhookDeps } from "@/lib/server/deps";

/**
 * Sends due outbox rows that a crashed or failed request left behind. Meant for
 * a scheduled job: `POST` with header `x-limpid-drain-secret: $LIMPID_DRAIN_SECRET`.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = drainAuth(process.env.LIMPID_DRAIN_SECRET, request.headers.get("x-limpid-drain-secret"));
  if (!auth.ok) return Response.json({ error: auth.status === 503 ? "drain is not configured" : "unauthorized" }, { status: auth.status });
  const deps = webhookDeps();
  const result = await drainOutbox(deps.store, outboxSender(deps));
  return Response.json({ ok: true, ...result });
}
