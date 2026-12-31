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
import type { ModelFamily } from "../contracts";
import { modelFamilyOf } from "../models/registry";
import { priceOf, type PriceTable } from "./cost";
import { FREE_REVIEWERS, HOSTED_MODELS } from "./hosted";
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
  // Free hosted models (T-026), for when Bedrock refuses the account.
  ...HOSTED_MODELS,
];

/**
 * Resolve the configured reviewers (LIMPID_REVIEWER_MODELS) to reviewers. Commas separate reviewers; `|` separates
 * a reviewer from its backups (T-026): `a|b,c` is two reviewers, the first with one backup.
 * Throws on an unlisted id, an unknown family, a missing price, a family used by two reviewers, or a backup from
 * another family: a backup stands in for its reviewer, so it may not change which families reviewed.
 */
export function resolveReviewers(entries: readonly string[], prices: PriceTable, allowList: readonly string[] = REVIEWER_ALLOW_LIST): Reviewer[] {
  const familyOf = (id: string): ModelFamily => {
    if (!allowList.includes(id)) throw new Error(`reviewer model ${id} is not on the server-side allow-list`);
    const family = modelFamilyOf(id);
    if (!family) throw new Error(`reviewer model ${id} has no known model family`);
    priceOf(prices, id);
    return family;
  };
  const reviewers: Reviewer[] = [];
  for (const entry of entries.map((s) => s.trim()).filter(Boolean)) {
    const [modelId, ...backups] = entry.split("|").map((s) => s.trim());
    const family = familyOf(modelId);
    const clash = reviewers.find((r) => r.family === family);
    if (clash) throw new Error(`reviewer models ${clash.modelId} and ${modelId} are both ${family}; each reviewer must be a different family`);
    for (const id of backups) if (familyOf(id) !== family) throw new Error(`backup model ${id} is not ${family}; a backup must be the same family as ${modelId}`);
    if (new Set([modelId, ...backups]).size !== backups.length + 1) throw new Error(`reviewer model ${modelId} lists the same model twice`);
    reviewers.push({ modelId, family, ...(backups.length ? { backups } : {}) });
  }
  return reviewers;
}

/** One entry per reviewer, each still carrying its backups. `free` alone is the free hosted list. */
export function parseReviewerIds(value: string | undefined): string[] {
  return (value?.trim() === "free" ? FREE_REVIEWERS : (value ?? ""))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
