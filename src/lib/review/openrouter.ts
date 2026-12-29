/**
 * The fallback reviewer model client (T-026): OpenRouter's chat completions API,
 * for when this AWS account can't call Bedrock. Off unless LIMPID_REVIEWER_MODELS
 * names an `openrouter/...` model, and nothing switches to it by itself.
 *
 * Server-side only. Diffs leave AWS on this path, so each request pins one host,
 * allows no other, and requires zero data retention. It also caps the host's
 * price at the price we meter with, so a price rise refuses the call instead of
 * spending more than the ledger records.
 *
 * As with Bedrock, the reply is untrusted text that `reviewChunk` parses
 * strictly, and a reply without usage is refused.
 */
import { priceOf, type PriceTable } from "./cost";
import type { ReviewModel, ReviewModelRequest, ReviewModelResponse } from "./types";

export const OPENROUTER_PREFIX = "openrouter/";
const URL = "https://openrouter.ai/api/v1/chat/completions";
const NO_USAGE = { inputTokens: 0, outputTokens: 0 };

/** Host, full input window and the exact names a reply may carry (alias or dated version) per model, from OpenRouter's endpoint and ZDR lists on 2026-12-29. */
const ROUTES: Readonly<Record<string, { host: string; inputCeiling: number; answersAs: readonly string[] }>> = {
  "openrouter/amazon/nova-pro-v1": { host: "amazon-bedrock", inputCeiling: 300 * 1024, answersAs: ["amazon/nova-pro-v1"] },
  "openrouter/qwen/qwen3-coder": { host: "deepinfra/turbo", inputCeiling: 256 * 1024, answersAs: ["qwen/qwen3-coder", "qwen/qwen3-coder-480b-a35b-07-25"] },
};

interface Completion {
  model?: unknown;
  error?: unknown;
  choices?: { finish_reason?: unknown; error?: unknown; message?: { content?: unknown } }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

export function openRouterReviewModel(apiKey: string, prices: PriceTable, send: typeof fetch = fetch): ReviewModel {
  return {
    inputCeiling: (id) => ROUTES[id]?.inputCeiling,
    async complete(request: ReviewModelRequest): Promise<ReviewModelResponse> {
      const route = ROUTES[request.modelId];
      if (!route) return { text: "", error: "No OpenRouter route for this reviewer model", usage: NO_USAGE };
      const price = priceOf(prices, request.modelId);
      const slug = request.modelId.slice(OPENROUTER_PREFIX.length);
      const response = await send(URL, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: slug,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
          max_tokens: request.maxOutputTokens,
          stream: false,
          provider: {
            only: [route.host],
            allow_fallbacks: false,
            data_collection: "deny",
            zdr: true,
            max_price: { prompt: price.inputPerMillion, completion: price.outputPerMillion },
          },
          // Never let a prompt be shortened: the missing part would go unreviewed.
          plugins: [{ id: "context-compression", enabled: false }],
        }),
        cache: "no-store",
        redirect: "error",
        signal: request.signal,
      });
      if (!response.ok) {
        // Only the status: an error body can echo the prompt.
        const error = `OpenRouter refused the review (HTTP ${response.status})`;
        // A bad key or an empty balance is refused before any model runs, so it costs nothing.
        if (response.status === 401 || response.status === 402) return { text: "", error, usage: NO_USAGE };
        throw new Error(error);
      }
      const body = (await response.json()) as Completion | null;
      const input = body?.usage?.prompt_tokens;
      const output = body?.usage?.completion_tokens;
      if (!isCount(input) || !isCount(output)) {
        throw new Error(`OpenRouter returned no valid token usage for ${request.modelId}; refusing an unmetered review`);
      }
      const usage = { inputTokens: input, outputTokens: output };
      // The ledger names the model that reviewed, so an answer from any other must not count as this one's.
      if (typeof body?.model !== "string" || !route.answersAs.includes(body.model)) {
        return { text: "", error: "OpenRouter answered with a different model", usage };
      }
      const choice = body.choices?.length === 1 ? body.choices[0] : undefined;
      if (body.error || !choice || choice.error || choice.finish_reason !== "stop") {
        return { text: "", error: "Incomplete OpenRouter review", usage };
      }
      const text = choice.message?.content;
      return { text: typeof text === "string" ? text : "", usage };
    },
  };
}
