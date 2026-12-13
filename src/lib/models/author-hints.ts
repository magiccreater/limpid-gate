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
const MAX_MATCHED_CHARS = 200;

/**
 * GitHub bot logins that unambiguously map to a single model family.
 * Multi-model coding harnesses (e.g. copilot-swe-agent[bot]) and non-AI bots
 * (dependabot[bot], renovate[bot], github-actions[bot], web-flow) are
 * intentionally omitted so we never guess a wrong family.
 */
const SINGLE_FAMILY_BOT_LOGINS: Readonly<Record<string, ModelFamily>> = {
  "claude[bot]": "anthropic",
  "claude-code[bot]": "anthropic",
  "anthropic-claude[bot]": "anthropic",
  "codex[bot]": "openai",
  "openai-codex[bot]": "openai",
  "chatgpt-codex-connector[bot]": "openai",
  "gemini-code-assist[bot]": "google",
  "google-gemini[bot]": "google",
  "google-labs-jules[bot]": "google",
  "mistral-code[bot]": "mistral",
  "devstral[bot]": "mistral",
  "qwen-coder[bot]": "qwen",
  "deepseek-coder[bot]": "deepseek",
  "grok-code[bot]": "xai",
};

/**
 * Explicit AI agent email addresses used in git author/committer or
 * Co-Authored-By trailers. Generic corporate domains (e.g. @google.com,
 * @amazon.com, @meta.com) are intentionally excluded so human engineers are
 * never misclassified.
 */
const SINGLE_FAMILY_EMAILS: Readonly<Record<string, ModelFamily>> = {
  "noreply@anthropic.com": "anthropic",
  "claude@anthropic.com": "anthropic",
  "codex@openai.com": "openai",
  "noreply@openai.com": "openai",
  "gemini-code-assist@google.com": "google",
  "gemini@google.com": "google",
  "jules@google.com": "google",
};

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
 * Explicit model/agent text patterns used inside trailer values and AI author
 * identities. All regexes are bounded, linear-time, and word-delimited.
 *
 * `strictIdentity` rules avoid false positives on human names (e.g. a human
 * named "Claude Martin <claude@acme.com>") by requiring an explicit AI model
 * qualifier, provider name, or known agent email/bot login. Explicit model
 * trailers (`Model:`, `AI-Model:`, `Agent:`, etc.) also accept bare model
 * names like `Model: claude` or `Agent: gemini`.
 */
const STRICT_TEXT_FAMILY_RULES: readonly TextFamilyRule[] = [
  {
    family: "anthropic",
    pattern: /\b(?:claude[-_\s./](?:opus|sonnet|haiku|code|\d)|anthropic)\b/i,
  },
  {
    family: "openai",
    pattern: /\b(?:openai|codex|chatgpt|gpt-[345](?:\.\d+)?|o[134](?:-mini|-pro|-preview)?)\b/i,
  },
  {
    family: "amazon-nova",
    pattern: /\b(?:amazon[-_\s./]nova|nova[-_\s](?:pro|lite|micro|premier|sonic|canvas|reel))\b/i,
  },
  {
    family: "google",
    pattern: /\b(?:gemini[-_\s./](?:pro|flash|ultra|code|assist|\d)|google[-_\s]labs[-_\s]jules)\b/i,
  },
  {
    family: "mistral",
    pattern: /\b(?:mistral|mixtral|codestral|devstral|pixtral)\b/i,
  },
  {
    family: "deepseek",
    pattern: /\bdeepseek\b/i,
  },
  {
    family: "qwen",
    pattern: /\bqwen(?:[-_\s]?\d)?\b/i,
  },
  {
    family: "moonshot",
    pattern: /\b(?:moonshot(?:ai)?|kimi[-_\s]k\d)\b/i,
  },
  {
    family: "meta-llama",
    pattern: /\b(?:meta[-_\s./]llama|llama[-_\s]?[234](?:\.\d)?)\b/i,
  },
  {
    family: "xai",
    pattern: /\b(?:grok(?:[-_\s]?\d)?|xai)\b/i,
  },
];

const MODEL_TRAILER_EXTRA_RULES: readonly TextFamilyRule[] = [
  {
    family: "anthropic",
    pattern: /\bclaude\b/i,
  },
  {
    family: "google",
    pattern: /\bgemini\b/i,
  },
];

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
  return SINGLE_FAMILY_BOT_LOGINS[normalized] ?? null;
}

function matchTextSignals(text: string, allowBareModelNames: boolean): ModelFamily[] {
  const found = new Set<ModelFamily>();
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  // 1. Check if any whitespace/angle-bracket token is a known Bedrock model ID
  //    or an explicit single-family agent email or bot login.
  const tokens = trimmed.split(/[\s<>(),;]+/);
  for (const token of tokens) {
    if (!token) {
      continue;
    }
    const lower = token.toLowerCase();
    const emailFamily = SINGLE_FAMILY_EMAILS[lower];
    if (emailFamily) {
      found.add(emailFamily);
      continue;
    }
    const botFamily = SINGLE_FAMILY_BOT_LOGINS[lower];
    if (botFamily) {
      found.add(botFamily);
      continue;
    }
    const bedrockFamily = modelFamilyOf(token);
    if (bedrockFamily) {
      found.add(bedrockFamily);
    }
  }

  // 2. Match explicit model/agent names in the text.
  for (const rule of STRICT_TEXT_FAMILY_RULES) {
    if (rule.pattern.test(trimmed)) {
      found.add(rule.family);
    }
  }
  if (allowBareModelNames) {
    for (const rule of MODEL_TRAILER_EXTRA_RULES) {
      if (rule.pattern.test(trimmed)) {
        found.add(rule.family);
      }
    }
  }

  return Array.from(found).sort();
}

interface ParsedTrailer {
  key: string;
  rawLine: string;
  value: string;
}

const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):[ \t]+(.+)$/;

/**
 * Extract trailing git trailers from the end of a commit message.
 * Only inspects contiguous `Key: Value` lines at the end of the message
 * (ignoring trailing blank lines), and never treats the subject line (line 0)
 * as a trailer. This avoids false positives from prose in the commit subject
 * or body while still handling commits that omit a blank line before trailers.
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

  // Trim trailing empty/whitespace lines.
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === "") {
    end--;
  }
  if (end <= 0) {
    // Line 0 is the commit subject, never a trailer.
    return [];
  }

  const trailers: ParsedTrailer[] = [];
  for (let i = end; i >= 1; i--) {
    const line = lines[i].trim();
    if (line === "") {
      // Reached the blank line separating the trailer block from the body.
      break;
    }
    const match = TRAILER_LINE_RE.exec(line);
    if (!match) {
      break;
    }
    trailers.push({
      key: match[1].toLowerCase(),
      rawLine: line,
      value: match[2].trim(),
    });
  }

  return trailers.reverse();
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

    // 2b. Commit author & committer name/email identities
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
      for (const fam of matchTextSignals(identityText, false)) {
        record(fam, "commit_author", identityText);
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
      for (const fam of matchTextSignals(trailer.value, source === "commit_trailer")) {
        record(fam, source, trailer.rawLine);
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
