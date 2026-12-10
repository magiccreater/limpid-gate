import { handleWebhook } from "@/lib/github/webhook-handler";
import { webhookDeps } from "@/lib/server/deps";

/**
 * GitHub App webhook. The logic lives in `handleWebhook` (verify, claim the
 * delivery in the ledger, reconcile, publish through the outbox) so it can be
 * tested with an in-memory store and a fake GitHub.
 */
export async function POST(request: Request): Promise<Response> {
  return handleWebhook(request, webhookDeps());
}
