/**
 * One bounded review call (T-008): prompt the model on one chunk, wait at most
 * `timeoutMs` (or until the caller's signal aborts), and parse strictly.
 * A timeout, a transport error or invalid output is `error`: the gate counts
 * it as a failure, never a pass (adversarial test 8).
 */
import type { DiffChunk } from "./chunk";
import { callTokenBound } from "./cost";
import { parseVerdict } from "./parse";
import { buildReviewPrompt } from "./prompt";
import type { ReviewFinding, ReviewModel, Reviewer, TokenUsage } from "./types";

export const DEFAULT_CHUNK_TIMEOUT_MS = 25_000;
export const MAX_OUTPUT_TOKENS = 2_000;

export interface ChunkReview {
  status: "pass" | "fail" | "error";
  summary: string;
  findings: ReviewFinding[];
  usage: TokenUsage;
  /** Why the call produced no usable verdict (status "error"). */
  error?: string;
  /** True when `usage` is the call's bound: it was sent but no usage came back (it failed or timed out). */
  usageEstimated?: boolean;
}

const NO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0 };

export async function reviewChunk(
  model: ReviewModel,
  reviewer: Reviewer,
  chunk: DiffChunk,
  options: { chunkCount: number; timeoutMs?: number; signal?: AbortSignal; nonce?: string },
): Promise<ChunkReview> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS;
  const prompt = buildReviewPrompt(chunk, options.chunkCount, options.nonce);
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason ?? new Error("review aborted"));
  if (options.signal?.aborted) onAbort();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => controller.abort(new Error(`review call timed out after ${timeoutMs} ms`)), timeoutMs);
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    if (controller.signal.aborted) reject(controller.signal.reason);
  });
  stopped.catch(() => {});

  if (controller.signal.aborted) {
    // Cancelled before the call: never send it.
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    return { status: "error", summary: "", findings: [], usage: NO_USAGE, error: reasonText(controller.signal.reason) };
  }
  try {
    const call = model.complete({ modelId: reviewer.modelId, system: prompt.system, user: prompt.user, maxOutputTokens: MAX_OUTPUT_TOKENS, signal: controller.signal });
    call.catch(() => {}); // if the timeout wins, a later failure of the abandoned call is expected
    // Cancellation first: when both have settled, the race takes the earlier entry.
    const response = await Promise.race([stopped, call]);
    // A reply that lands as the call is cancelled is not accepted.
    if (controller.signal.aborted) return { status: "error", summary: "", findings: [], usage: response.usage, error: reasonText(controller.signal.reason) };
    const parsed = parseVerdict(response.text);
    if (!parsed.ok) return { status: "error", summary: "", findings: [], usage: response.usage, error: `invalid reviewer output: ${parsed.error}` };
    return { status: parsed.verdict.verdict, summary: parsed.verdict.summary, findings: parsed.verdict.findings, usage: response.usage };
  } catch (e) {
    // Sent, so possibly billed, but no usage came back: meter the call's bound.
    return { status: "error", summary: "", findings: [], usage: callTokenBound(prompt.system, prompt.user, MAX_OUTPUT_TOKENS), usageEstimated: true, error: reasonText(e) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    controller.abort(new Error("review call finished"));
  }
}

function reasonText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
