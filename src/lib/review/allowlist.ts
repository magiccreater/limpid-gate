/**
 * Which models may review (T-008, plan rule 5). The list lives in server code,
 * never in client input; each reviewer's family comes from the server-side
 * registry, and two reviewers may not share a family, because the gate's
 * independence is counted in families, not model ids.
 *
 * The ids are cross-region inference profiles or on-demand ids offered in
 * ap-southeast-2 (catalog checked 2026-12-14). T-008c confirms access in the
 * project account before any is configured.
 */
import { modelFamilyOf } from "../models/registry";
import { priceOf, type PriceTable } from "./cost";
import type { Reviewer } from "./types";

export const REVIEWER_ALLOW_LIST: readonly string[] = [
  "au.anthropic.claude-haiku-5-5",
  "au.anthropic.claude-sonnet-5-5",
  "global.anthropic.claude-sonnet-5-5",
  "apac.amazon.nova-pro-v1:0",
  "apac.amazon.nova-lite-v1:0",
  "global.amazon.nova-2-lite-v1:0",
  "global.openai.gpt-6.2-sol",
  "global.moonshotai.kimi-k3.1",
  "global.xai.grok-4.7",
  // Callable in the project account and right on the demo diffs in repeated live runs (T-008c, 2026-12-14):
  // Qwen3 Coder 4 of 5 on v3, gpt-oss-120b and Gemma 3 27B every time, Devstral 2 half the time on v3.
  "qwen.qwen3-coder-480b-a35b-v1:0",
  "openai.gpt-oss-120b-1:0",
  "google.gemma-3-27b-it",
  "mistral.devstral-2-123b",
  // The same two default reviewers through OpenRouter (T-026), for when Bedrock refuses the account.
  "openrouter/amazon/nova-pro-v1",
  "openrouter/qwen/qwen3-coder",
];

/**
 * Resolve configured reviewer ids (e.g. LIMPID_REVIEWER_MODELS, comma separated) to reviewers.
 * Throws on an unlisted id, an unknown family, a repeated family, or a missing price.
 */
export function resolveReviewers(ids: readonly string[], prices: PriceTable, allowList: readonly string[] = REVIEWER_ALLOW_LIST): Reviewer[] {
  const reviewers: Reviewer[] = [];
  for (const id of ids.map((s) => s.trim()).filter(Boolean)) {
    if (!allowList.includes(id)) throw new Error(`reviewer model ${id} is not on the server-side allow-list`);
    const family = modelFamilyOf(id);
    if (!family) throw new Error(`reviewer model ${id} has no known model family`);
    const clash = reviewers.find((r) => r.family === family);
    if (clash) throw new Error(`reviewer models ${clash.modelId} and ${id} are both ${family}; each reviewer must be a different family`);
    priceOf(prices, id);
    reviewers.push({ modelId: id, family });
  }
  return reviewers;
}

export function parseReviewerIds(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
