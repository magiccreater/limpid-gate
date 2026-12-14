import type {
  AuthorFamilyHint,
  AuthorHintEvidence,
  AuthorHintInput,
  AuthorHintSource,
  DetectAuthorFamilyHint,
  ModelFamily,
} from "../contracts";
import { modelFamilyOf } from "./registry";

const MAX_MESSAGE_CHARS = 64 * 1024;
const MAX_TRAILER_VALUE_CHARS = 1024;
const MAX_TOKENS_PER_VALUE = 32;
const MAX_MATCHED_CHARS = 200;

/**
 * GitHub bot logins that unambiguously map to a single model family.
 * Multi-model coding harnesses (e.g. copilot-swe-agent[bot]) and non-AI bots
 * (dependabot[bot], renovate[bot], github-actions[bot], web-flow) are
 * intentionally omitted so we never guess a wrong family.
 *
 * Uses a Map (never plain-object indexing) so inherited Object.prototype keys
 * like "constructor" or "toString" can never match.
 */
const SINGLE_FAMILY_BOT_LOGINS = new Map<string, ModelFamily>([
  ["claude[bot]", "anthropic"],
  ["claude-code[bot]", "anthropic"],
  ["anthropic-claude[bot]", "anthropic"],
  ["codex[bot]", "openai"],
  ["openai-codex[bot]", "openai"],
  ["chatgpt-codex-connector[bot]", "openai"],
  ["gemini-code-assist[bot]", "google"],
  ["google-gemini[bot]", "google"],
  ["google-labs-jules[bot]", "google"],
  ["mistral-code[bot]", "mistral"],
  ["devstral[bot]", "mistral"],
  ["qwen-coder[bot]", "qwen"],
  ["deepseek-coder[bot]", "deepseek"],
  ["grok-code[bot]", "xai"],
]);

/**
 * Explicit AI agent email addresses used in git author/committer or
 * Co-Authored-By trailers. Generic corporate domains (e.g. @anthropic.com,
 * @openai.com, @mistral.ai, @google.com, @amazon.com, @meta.com) are
 * intentionally excluded so human engineers are never misclassified.
 *
 * Uses a Map (never plain-object indexing) so inherited Object.prototype keys
 * can never match.
 */
const SINGLE_FAMILY_EMAILS = new Map<string, ModelFamily>([
  ["noreply@anthropic.com", "anthropic"],
  ["claude@anthropic.com", "anthropic"],
  ["codex@openai.com", "openai"],
  ["noreply@openai.com", "openai"],
  ["gemini-code-assist@google.com", "google"],
  ["gemini@google.com", "google"],
  ["jules@google.com", "google"],
]);

/**
 * Trailer keys (lowercased) inspected for model/agent family hints.
 * Co-Authored-By is handled separately so its source is "co_authored_by".
 */
const MODEL_TRAILER_KEYS = new Set([
  "model",
  "ai-model",
  "agent-model",
  "author-model",
  "llm-model",
  "generated-by",
  "assisted-by",
  "agent",
  "x-ai-model",
  "x-author-model",
]);

interface TextFamilyRule {
  family: ModelFamily;
  pattern: RegExp;
}

/**
 * Explicit versioned/tiered model names safe to match inside identity fields
 * (`Co-Authored-By` and commit author/committer). Bare provider names and short
 * model tokens (`anthropic`, `openai`, `codex`, `mistral`, `xai`, `grok`,
 * `o1`/`o3`/`o4`, `deepseek`, `qwen`) are intentionally excluded here so human
 * names and corporate email domains (e.g. `jane@anthropic.com`,
 * `jean@mistral.ai`, `Grok Smith <grok@example.com>`, `bob@o3.io`) are never
 * misclassified.
 */
const IDENTITY_MODEL_RULES: readonly TextFamilyRule[] = [
  {
    family: "anthropic",
    pattern: /\bclaude[-_\s./](?:opus|sonnet|haiku|code|\d(?:\.\d+)?)\b/i,
  },
  {
    family: "openai",
    pattern: /\b(?:gpt-\d+(?:\.\d+)?|o[134]-(?:mini|pro|preview))\b/i,
  },
  {
    family: "amazon-nova",
    pattern: /\b(?:amazon[-_\s./]nova|nova[-_\s](?:pro|lite|micro|premier|sonic|canvas|reel))\b/i,
  },
  {
    family: "google",
    pattern: /\b(?:gemini[-_\s./](?:pro|flash|ultra|code|assist|\d(?:\.\d+)?)|google[-_\s]labs[-_\s]jules)\b/i,
  },
  {
    family: "mistral",
    pattern: /\b(?:mistral[-_\s](?:large|medium|small|nemo|codestral|\d)|mixtral[-_\s]\d|codestral|devstral|pixtral)\b/i,
  },
  {
    family: "deepseek",
    pattern: /\bdeepseek[-_\s](?:r\d|v\d|coder|chat)\b/i,
  },
  {
    family: "qwen",
    pattern: /\bqwen[-_\s]?\d(?:\.\d)?\b/i,
  },
  {
    family: "moonshot",
    pattern: /\bkimi[-_\s]k\d\b/i,
  },
  {
    family: "meta-llama",
    pattern: /\b(?:meta[-_\s./]llama|llama[-_\s]?[234](?:\.\d)?)\b/i,
  },
  {
    family: "xai",
    pattern: /\bgrok[-_\s]\d(?:\.\d)?\b/i,
  },
];

/**
 * Additional bare model/provider tokens accepted ONLY in explicit model/agent
 * trailers (`Model:`, `AI-Model:`, `Generated-By:`, etc.), never in human
 * identity fields. Short `o1`/`o3`/`o4` tokens are matched only when they are
 * the entire trailer value so prose like `Agent: o3 visa paperwork` does not
 * false-positive.
 */
const MODEL_TRAILER_EXTRA_RULES: readonly TextFamilyRule[] = [
  {
    family: "anthropic",
    pattern: /\b(?:claude|anthropic)\b/i,
  },
  {
    family: "openai",
    pattern: /\b(?:openai|codex|chatgpt)\b/i,
  },
  {
    family: "openai",
    pattern: /^o[134]$/i,
  },
  {
    family: "google",
    pattern: /\bgemini\b/i,
  },
  {
    family: "mistral",
    pattern: /\b(?:mistral|mixtral)\b/i,
  },
  {
    family: "deepseek",
    pattern: /\bdeepseek\b/i,
  },
  {
    family: "qwen",
    pattern: /\bqwen\b/i,
  },
  {
    family: "moonshot",
    pattern: /\bmoonshot(?:ai)?\b/i,
  },
  {
    family: "xai",
    pattern: /\b(?:grok|xai)\b/i,
  },
];

interface SignalMatch {
  family: ModelFamily;
  matched: string;
}

function sanitizeMatched(value: string): string {
  const cleaned = value.replace(/[\r\n\t]+/g, " ").trim();
  if (cleaned.length <= MAX_MATCHED_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_MATCHED_CHARS - 3)}...`;
}

function matchBotLogin(login: string | null | undefined): ModelFamily | null {
  if (typeof login !== "string") {
    return null;
  }
  const normalized = login.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  return SINGLE_FAMILY_BOT_LOGINS.get(normalized) ?? null;
}

/**
 * Match signals in an identity or trailer value, returning only the matched
 * token (email, bot login, Bedrock model ID, or explicit model phrase) so
 * human names and unrelated text are never stored in `evidence.matched`.
 */
function matchTextSignals(text: string, isModelTrailer: boolean): SignalMatch[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_TRAILER_VALUE_CHARS) {
    return [];
  }

  const results: SignalMatch[] = [];
  const seenFamilies = new Set<ModelFamily>();

  const add = (family: ModelFamily, matched: string): void => {
    if (seenFamilies.has(family)) {
      return;
    }
    seenFamilies.add(family);
    results.push({ family, matched });
  };

  // 1. Exact token checks: known AI agent emails, single-family bot logins,
  //    and canonical Bedrock model IDs via modelFamilyOf.
  const tokens = trimmed.split(/[\s<>(),;]+/);
  const limit = Math.min(tokens.length, MAX_TOKENS_PER_VALUE);
  for (let i = 0; i < limit; i++) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    const lower = token.toLowerCase();
    const emailFamily = SINGLE_FAMILY_EMAILS.get(lower);
    if (emailFamily) {
      add(emailFamily, lower);
      continue;
    }
    const botFamily = SINGLE_FAMILY_BOT_LOGINS.get(lower);
    if (botFamily) {
      add(botFamily, lower);
      continue;
    }
    // Only parse Bedrock-style provider.model IDs in explicit model trailers;
    // in human names/emails, domain tokens like "mistral.ai" must not match.
    if (isModelTrailer) {
      const bedrockFamily = modelFamilyOf(token);
      if (bedrockFamily) {
        add(bedrockFamily, token);
      }
    }
  }

  // 2. Explicit versioned/tiered model names (safe in both identities and trailers).
  for (const rule of IDENTITY_MODEL_RULES) {
    if (seenFamilies.has(rule.family)) {
      continue;
    }
    const m = rule.pattern.exec(trimmed);
    if (m) {
      add(rule.family, m[0]);
    }
  }

  // 3. Bare model/provider names (explicit Model:/AI-Model:/Agent: trailers only).
  if (isModelTrailer) {
    for (const rule of MODEL_TRAILER_EXTRA_RULES) {
      if (seenFamilies.has(rule.family)) {
        continue;
      }
      const m = rule.pattern.exec(trimmed);
      if (m) {
        add(rule.family, m[0]);
      }
    }
  }

  return results;
}

interface ParsedTrailer {
  key: string;
  value: string;
}

const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):[ \t]+(.+)$/;
const CONTINUATION_LINE_RE = /^[ \t]+(.+)$/;

/**
 * Extract git trailers from the final trailer paragraph of a commit message,
 * matching `git interpret-trailers --parse`:
 * - Requires a blank line separating the trailer paragraph from the commit
 *   subject/body (so line 0 and prose-attached lines are never trailers).
 * - Supports RFC-822 / git folded continuation lines (indented with space/tab).
 * - If any non-blank line in the final paragraph is neither a `Key: Value`
 *   trailer nor a continuation of a preceding trailer, the paragraph is treated
 *   as body prose and no trailers are returned.
 */
function extractTrailingTrailers(message: string): ParsedTrailer[] {
  if (typeof message !== "string" || !message) {
    return [];
  }
  const bounded =
    message.length > MAX_MESSAGE_CHARS
      ? message.slice(message.length - MAX_MESSAGE_CHARS)
      : message;

  const lines = bounded.split(/\r?\n/);

  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === "") {
    end--;
  }
  if (end <= 0) {
    return [];
  }

  // Locate the blank line preceding the final paragraph.
  let blankIdx = end;
  while (blankIdx >= 0 && lines[blankIdx].trim() !== "") {
    blankIdx--;
  }
  if (blankIdx < 0) {
    // No blank line before the final paragraph (only subject/body without a trailer block).
    return [];
  }

  const trailers: ParsedTrailer[] = [];
  for (let i = blankIdx + 1; i <= end; i++) {
    const rawLine = lines[i];
    const continuation = CONTINUATION_LINE_RE.exec(rawLine);
    if (continuation && trailers.length > 0) {
      const prev = trailers[trailers.length - 1];
      prev.value = `${prev.value} ${continuation[1].trim()}`;
      continue;
    }
    const match = TRAILER_LINE_RE.exec(rawLine.trim());
    if (!match) {
      // Final paragraph contains non-trailer prose; reject the whole block.
      return [];
    }
    trailers.push({
      key: match[1].toLowerCase(),
      value: match[2].trim(),
    });
  }

  return trailers;
}

/**
 * Detect untrusted author-family hints from commit trailers (`Co-Authored-By:`
 * and explicit model/agent trailers), agent bot logins, and commit author /
 * committer identities.
 *
 * Pure, deterministic, never throws, and ALWAYS marks results `trust: "untrusted"`.
 */
export const detectAuthorFamilyHint: DetectAuthorFamilyHint = (
  input: AuthorHintInput,
): AuthorFamilyHint => {
  const evidence: AuthorHintEvidence[] = [];
  const seenEvidence = new Set<string>();
  const detectedFamilies = new Set<ModelFamily>();

  const record = (family: ModelFamily, source: AuthorHintSource, rawMatched: string): void => {
    const matched = sanitizeMatched(rawMatched);
    const dedupeKey = `${family}|${source}|${matched}`;
    if (seenEvidence.has(dedupeKey)) {
      return;
    }
    seenEvidence.add(dedupeKey);
    detectedFamilies.add(family);
    evidence.push({ family, source, matched });
  };

  if (!input || typeof input !== "object") {
    return {
      family: null,
      families: [],
      trust: "untrusted",
      evidence: [],
    };
  }

  // 1. PR author bot login
  const prBotFamily = matchBotLogin(input.prAuthorLogin);
  if (prBotFamily && typeof input.prAuthorLogin === "string") {
    record(prBotFamily, "bot_account", input.prAuthorLogin);
  }

  // 2. Per-commit metadata & trailers
  const commits = Array.isArray(input.commits) ? input.commits : [];
  for (const commit of commits) {
    if (!commit || typeof commit !== "object") {
      continue;
    }

    // 2a. Commit author & committer bot logins
    for (const login of [commit.authorLogin, commit.committerLogin]) {
      const botFamily = matchBotLogin(login);
      if (botFamily && typeof login === "string") {
        record(botFamily, "bot_account", login);
      }
    }

    // 2b. Commit author & committer name/email identities (strictly AI identities only)
    const identityPairs: Array<[string | null | undefined, string | null | undefined]> = [
      [commit.authorName, commit.authorEmail],
      [commit.committerName, commit.committerEmail],
    ];
    for (const [name, email] of identityPairs) {
      const parts = [
        typeof name === "string" ? name.trim() : "",
        typeof email === "string" && email.trim() ? `<${email.trim()}>` : "",
      ].filter(Boolean);
      if (parts.length === 0) {
        continue;
      }
      const identityText = parts.join(" ");
      for (const hit of matchTextSignals(identityText, false)) {
        record(hit.family, "commit_author", hit.matched);
      }
    }

    // 2c. Trailing commit trailers
    const trailers = extractTrailingTrailers(commit.message);
    for (const trailer of trailers) {
      let source: AuthorHintSource | null = null;
      if (trailer.key === "co-authored-by") {
        source = "co_authored_by";
      } else if (MODEL_TRAILER_KEYS.has(trailer.key)) {
        source = "commit_trailer";
      }
      if (!source) {
        continue;
      }
      for (const hit of matchTextSignals(trailer.value, source === "commit_trailer")) {
        record(hit.family, source, hit.matched);
      }
    }
  }

  const families = Array.from(detectedFamilies).sort();
  return {
    family: families.length === 1 ? families[0] : null,
    families,
    trust: "untrusted",
    evidence,
  };
};
