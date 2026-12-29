/**
 * The fallback reviewer model client (T-026): OpenRouter's chat completions API,
 * for when this AWS account can't call Bedrock. Off unless LIMPID_REVIEWER_MODELS
 * names an `openrouter/...` model, and nothing switches to it by itself.
 *
 * Server-side only, and free models only: every request sets the most it will pay to
 * zero, so a model that stops being free is refused instead of billed. Diffs leave AWS
 * on this path, so each request pins one host, allows no other and denies data
 * collection. A host on OpenRouter's zero-retention list is held to it; any other may
 * only be sent public code.
 *
 * As with Bedrock, the reply is untrusted text that `reviewChunk` parses
 * strictly, and a reply without usage is refused.
 */
import type { ReviewModel, ReviewModelRequest, ReviewModelResponse } from "./types";

export const OPENROUTER_PREFIX = "openrouter/";
const URL = "https://openrouter.ai/api/v1/chat/completions";
const NO_USAGE = { inputTokens: 0, outputTokens: 0 };
/** These models always reason before they answer, so they need more room and time than the Bedrock pair. */
const OUTPUT_CEILING = 8_000;
const TIMEOUT_MS = 40_000;

interface Route {
  host: string;
  inputCeiling: number;
  /** The exact names a reply may carry (alias or dated version). */
  answersAs: readonly string[];
  /** On OpenRouter's zero-data-retention endpoint list, so each request can require it. */
  zeroRetention: boolean;
}

/** From OpenRouter's model, endpoint and ZDR lists on 2026-12-29. */
const ROUTES: Readonly<Record<string, Route>> = {
  "openrouter/z-ai/glm-5.3:free": { host: "decart/fp4", inputCeiling: 1024 * 1024, answersAs: ["z-ai/glm-5.3:free", "z-ai/glm-5.3", "z-ai/glm-5.3-20260816", "z-ai/glm-5.3-20260816:free"], zeroRetention: true },
  "openrouter/prime-intellect/intellect-4:free": { host: "primeintellect/mxfp8", inputCeiling: 1024 * 1024, answersAs: ["prime-intellect/intellect-4:free", "prime-intellect/intellect-4", "prime-intellect/intellect-4-20261218", "prime-intellect/intellect-4-20261218:free"], zeroRetention: false },
};

interface Completion {
  model?: unknown;
  error?: unknown;
  choices?: { finish_reason?: unknown; error?: unknown; message?: { content?: unknown } }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

export function openRouterReviewModel(apiKey: string, send: typeof fetch = fetch): ReviewModel {
  return {
    inputCeiling: (id) => ROUTES[id]?.inputCeiling,
    outputCeiling: (id) => (ROUTES[id] ? OUTPUT_CEILING : undefined),
    timeoutMs: (id) => (ROUTES[id] ? TIMEOUT_MS : undefined),
    publicOnly: (id) => ROUTES[id]?.zeroRetention !== true,
    async complete(request: ReviewModelRequest): Promise<ReviewModelResponse> {
      const route = ROUTES[request.modelId];
      if (!route) return { text: "", error: "No OpenRouter route for this reviewer model", usage: NO_USAGE };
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
          reasoning: { effort: "low" },
          stream: false,
          provider: {
            only: [route.host],
            allow_fallbacks: false,
            data_collection: "deny",
            ...(route.zeroRetention ? { zdr: true } : {}),
            max_price: { prompt: 0, completion: 0 },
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
