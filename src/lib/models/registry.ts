import type { ModelFamily, ModelFamilyOf } from "../contracts";

/**
 * Cross-region Bedrock inference profile prefixes stripped before matching.
 * Kept sorted longest-first so "us-gov." is stripped before "us.".
 */
const CROSS_REGION_PREFIXES = [
  "us-gov.",
  "global.",
  "apac.",
  "us.",
  "eu.",
  "au.",
  "jp.",
  "ca.",
] as const;

interface FamilyRule {
  family: ModelFamily;
  matches: (provider: string, modelName: string) => boolean;
}

const FAMILY_RULES: readonly FamilyRule[] = [
  {
    family: "anthropic",
    matches: (provider, model) => provider === "anthropic" && model.length > 0,
  },
  {
    family: "amazon-nova",
    matches: (provider, model) => provider === "amazon" && model.startsWith("nova-"),
  },
  {
    family: "openai",
    matches: (provider, model) => provider === "openai" && model.length > 0,
  },
  {
    family: "mistral",
    matches: (provider, model) => provider === "mistral" && model.length > 0,
  },
  {
    family: "deepseek",
    matches: (provider, model) => provider === "deepseek" && model.length > 0,
  },
  {
    family: "qwen",
    matches: (provider, model) => provider === "qwen" && model.length > 0,
  },
  {
    family: "moonshot",
    matches: (provider, model) =>
      (provider === "moonshot" || provider === "moonshotai") && model.length > 0,
  },
  {
    family: "meta-llama",
    matches: (provider, model) => provider === "meta" && model.startsWith("llama"),
  },
  {
    family: "google",
    matches: (provider, model) => provider === "google" && model.length > 0,
  },
  {
    family: "xai",
    matches: (provider, model) => provider === "xai" && model.length > 0,
  },
  {
    family: "zai",
    matches: (provider, model) => provider === "zai" && model.length > 0,
  },
  {
    family: "nvidia",
    matches: (provider, model) => provider === "nvidia" && model.length > 0,
  },
];

/** Hosted reviewer IDs (T-026), listed one by one: any other ID with a slash has no family. */
const HOSTED_FAMILIES: ReadonlyMap<string, ModelFamily> = new Map([
  ["openrouter/nvidia/nemotron-3-ultra-550b-a55b:free", "nvidia"],
  ["openrouter/nvidia/nemotron-3.5-super-vl:free", "nvidia"],
  ["groq/qwen/qwen3.8-27b", "qwen"],
]);

/**
 * Map a Bedrock model ID or cross-region inference-profile ID to its canonical
 * model family.
 *
 * Normalization rules (pure, deterministic):
 * - Trims surrounding whitespace and normalizes ASCII case to lowercase so inputs
 *   differing only in casing (e.g. `GLOBAL.Anthropic.Claude-Sonnet-4-6`) always
 *   resolve to the same family and cannot bypass quorum checks.
 * - Strips one known cross-region prefix (`us.`, `eu.`, `apac.`, `au.`, `jp.`,
 *   `ca.`, `us-gov.`, `global.`).
 * - Strips trailing `:version` / `:context` suffixes (e.g. `:0`, `:1`, `:200k`).
 * - Returns `null` for any unknown provider, unknown Amazon/Meta sub-family, or
 *   malformed ID. Never guesses.
 */
export const modelFamilyOf: ModelFamilyOf = (bedrockModelId: string): ModelFamily | null => {
  if (typeof bedrockModelId !== "string") {
    return null;
  }

  let normalized = bedrockModelId.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  if (normalized.includes("/")) return HOSTED_FAMILIES.get(normalized) ?? null;

  for (const prefix of CROSS_REGION_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length);
      break;
    }
  }

  // Strip trailing ":0", ":1", ":200k", etc.
  const colonIdx = normalized.indexOf(":");
  if (colonIdx >= 0) {
    normalized = normalized.slice(0, colonIdx);
  }

  const dotIdx = normalized.indexOf(".");
  if (dotIdx <= 0 || dotIdx === normalized.length - 1) {
    return null;
  }

  const provider = normalized.slice(0, dotIdx);
  const modelName = normalized.slice(dotIdx + 1);
  if (!modelName || modelName.includes(" ")) {
    return null;
  }

  for (const rule of FAMILY_RULES) {
    if (rule.matches(provider, modelName)) {
      return rule.family;
    }
  }

  return null;
};
