/**
 * Reviewer models reached over an OpenAI-style chat API (T-026): OpenRouter and Groq,
 * for when this AWS account can't call Bedrock. Off unless LIMPID_REVIEWER_MODELS names
 * one of these ids.
 *
 * Server-side only, and free models only. Every OpenRouter request sets the most it will
 * pay to zero; Groq's free plan refuses a request over its limits instead of billing it.
 * Diffs leave AWS on this path and neither host can be held to zero retention by the
 * request, so these models may only be sent public code.
 *
 * As with Bedrock, the reply is untrusted text that `reviewChunk` parses strictly, and a
 * reply without usage is refused. A service that gives no answer at all (over its limit,
 * down, refusing the key) is `ReviewerUnavailable`, the only thing a backup may step in for.
 */
import type { PriceTable } from "./cost";
import { answerBody } from "./parse";
import { ReviewerUnavailable, type ReviewModel, type ReviewModelRequest, type ReviewModelResponse } from "./types";

export type HostedService = "OpenRouter" | "Groq";

interface Route {
  service: HostedService;
  /** The model's name at the service. */
  model: string;
  inputCeiling: number;
  outputCeiling: number;
  timeoutMs: number;
  /** The exact names a reply may carry (alias or dated version). */
  answersAs: readonly string[];
  /** Request fields beyond the messages and the output limit. */
  extra: Readonly<Record<string, unknown>>;
}

const URLS: Readonly<Record<HostedService, string>> = {
  OpenRouter: "https://openrouter.ai/api/v1/chat/completions",
  Groq: "https://api.groq.com/openai/v1/chat/completions",
};

/** One named host, no other, and never a cent. NVIDIA's free host may keep prompts, so the request has to allow it. */
const freeFromNvidia = {
  reasoning: { effort: "low" },
  provider: { only: ["nvidia"], allow_fallbacks: false, data_collection: "allow", max_price: { prompt: 0, completion: 0 } },
  // Never let a prompt be shortened: the missing part would go unreviewed.
  plugins: [{ id: "context-compression", enabled: false }],
};

const verdictFormat = {
  type: "json_schema",
  json_schema: {
    name: "review",
    strict: false,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["verdict", "summary", "findings"],
      properties: {
        summary: { type: "string" },
        findings: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["severity", "file", "line", "title", "detail", "blocking"],
            properties: {
              severity: { enum: ["critical", "high", "medium", "low"] },
              file: { type: "string" },
              line: { type: "integer", minimum: 1 },
              title: { type: "string" },
              detail: { type: "string" },
              blocking: { type: "boolean" },
            },
          },
        },
        verdict: { enum: ["pass", "fail"] },
      },
    },
  },
};

const NEMOTRON_ULTRA = "nvidia/nemotron-3-ultra-550b-a55b";
const NEMOTRON_SUPER = "nvidia/nemotron-3.5-super-vl";

const ROUTES: Readonly<Record<string, Route>> = {
  [`openrouter/${NEMOTRON_ULTRA}:free`]: {
    service: "OpenRouter", model: `${NEMOTRON_ULTRA}:free`, inputCeiling: 1024 * 1024, outputCeiling: 4_000, timeoutMs: 16_000,
    answersAs: [NEMOTRON_ULTRA, `${NEMOTRON_ULTRA}:free`], extra: freeFromNvidia,
  },
  [`openrouter/${NEMOTRON_SUPER}:free`]: {
    service: "OpenRouter", model: `${NEMOTRON_SUPER}:free`, inputCeiling: 1024 * 1024, outputCeiling: 4_000, timeoutMs: 16_000,
    answersAs: [NEMOTRON_SUPER, `${NEMOTRON_SUPER}:free`], extra: freeFromNvidia,
  },
  // Groq's free plan allows this model 1,000 output tokens a minute and refuses a request that could pass it.
  "groq/qwen/qwen3.8-27b": {
    service: "Groq", model: "qwen/qwen3.8-27b", inputCeiling: 131_072, outputCeiling: 900, timeoutMs: 10_000,
    answersAs: ["qwen/qwen3.8-27b"], extra: { temperature: 0.2, response_format: verdictFormat },
  },
};

export const HOSTED_MODELS: readonly string[] = Object.keys(ROUTES);
/** What the hosted models cost unless LIMPID_MODEL_PRICES says otherwise: every one of them runs on a free plan. */
export const HOSTED_PRICES: PriceTable = Object.fromEntries(HOSTED_MODELS.map((id) => [id, { inputPerMillion: 0, outputPerMillion: 0 }]));
/** What `LIMPID_REVIEWER_MODELS=free` stands for. Amplify allows 4,096 bytes for all settings, and these ids are long. */
export const FREE_REVIEWERS = `openrouter/${NEMOTRON_ULTRA}:free|openrouter/${NEMOTRON_SUPER}:free,groq/qwen/qwen3.8-27b`;
/** The service that runs this model, or undefined for a Bedrock id. */
export const hostedServiceOf = (id: string): HostedService | undefined => (Object.hasOwn(ROUTES, id) ? ROUTES[id].service : undefined);

interface Completion {
  model?: unknown;
  error?: unknown;
  choices?: { finish_reason?: unknown; error?: unknown; message?: { content?: unknown } }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
}

const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
/** Statuses that mean the service didn't review: bad key, no balance, model gone, timed out, too large for the plan, over a limit. */
const NO_ANSWER = new Set([401, 402, 403, 404, 408, 413, 429]);

/** Every string in a parsed answer, field names included: an error quotes unknown ones. */
function stringsIn(value: unknown): string[] {
  const found: string[] = [];
  const left = [value]; // not recursive: a deeply nested answer would overflow the stack and skip the check
  while (left.length > 0) {
    const v = left.pop();
    if (typeof v === "string") found.push(v);
    else if (v && typeof v === "object") for (const [name, inner] of Object.entries(v)) {
      found.push(name);
      left.push(inner);
    }
  }
  return found;
}

/** Whether the reply holds one of these keys whole, as it is or escaped. A part of one can't be told from other text. */
function repeats(text: string, keys: (string | undefined)[]): boolean {
  let answer: unknown = null;
  try {
    answer = JSON.parse(answerBody(text) ?? "");
  } catch {
    // Not a verdict, so none of it is stored.
  }
  const parts = stringsIn(answer);
  return keys.some((key) => !!key && (text.includes(key) || parts.some((part) => part.includes(key))));
}

export function hostedReviewModel(keys: Partial<Record<HostedService, string>>, send: typeof fetch = fetch): ReviewModel {
  const route = (id: string) => (Object.hasOwn(ROUTES, id) ? ROUTES[id] : undefined);
  return {
    inputCeiling: (id) => route(id)?.inputCeiling,
    outputCeiling: (id) => route(id)?.outputCeiling,
    timeoutMs: (id) => route(id)?.timeoutMs,
    publicOnly: () => true,
    async complete(request: ReviewModelRequest): Promise<ReviewModelResponse> {
      const r = route(request.modelId);
      const key = r && keys[r.service];
      if (!r || !key) return { text: "", error: "No route or key for this reviewer model", usage: { inputTokens: 0, outputTokens: 0 } };
      let response: Response;
      try {
        response = await send(URLS[r.service], {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: r.model,
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.user },
            ],
            [r.service === "Groq" ? "max_completion_tokens" : "max_tokens"]: request.maxOutputTokens,
            stream: false,
            ...r.extra,
          }),
          cache: "no-store",
          redirect: "error",
          signal: request.signal,
        });
      } catch {
        // reviewChunk knows whether this was its timeout or the job ending. Never rethrow what fetch threw: it can quote a header.
        if (request.signal.aborted) throw request.signal.reason;
        throw new ReviewerUnavailable(`${r.service} could not be reached`);
      }
      if (!response.ok) {
        // Only the status: an error body can echo the prompt.
        const error = `${r.service} refused the review (HTTP ${response.status})`;
        throw NO_ANSWER.has(response.status) || response.status >= 500 ? new ReviewerUnavailable(error) : new Error(error);
      }
      let body: Completion | null;
      try {
        body = (await response.json()) as Completion | null;
      } catch {
        if (request.signal.aborted) throw request.signal.reason;
        throw new Error(`${r.service} sent a reply that isn't JSON`); // the parser's own message quotes the reply
      }
      const input = body?.usage?.prompt_tokens;
      const output = body?.usage?.completion_tokens;
      if (!isCount(input) || !isCount(output)) {
        throw new Error(`${r.service} returned no valid token usage for ${request.modelId}; refusing an unmetered review`);
      }
      const usage = { inputTokens: input, outputTokens: output };
      // The ledger names the model that reviewed, so an answer from any other must not count as this one's.
      if (typeof body?.model !== "string" || !r.answersAs.includes(body.model)) {
        return { text: "", error: `${r.service} answered with a different model`, usage };
      }
      const choice = body.choices?.length === 1 ? body.choices[0] : undefined;
      if (body.error || !choice || choice.error || choice.finish_reason !== "stop") {
        return { text: "", error: `Incomplete ${r.service} review`, usage };
      }
      const text = choice.message?.content;
      // A finding can quote the change, and the change can contain this key. Never store it.
      if (typeof text === "string" && repeats(text, Object.values(keys))) return { text: "", error: `${r.service} repeated a secret in its reply`, usage };
      return { text: typeof text === "string" ? text : "", usage };
    },
  };
}
