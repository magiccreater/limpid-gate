/**
 * Shared contracts between modules. Change only through a reviewed PR:
 * other modules (and the other agent) build against these shapes.
 */

// ---------- Deterministic scanner (owner: Gemini, src/lib/scanner/) ----------

export type Severity = "critical" | "high" | "medium" | "low";

export type FindingCategory =
  | "secret"
  | "sqli"
  | "xss"
  | "cmd_injection"
  | "ssrf"
  | "unsafe_eval"
  | "prompt_injection"
  | "lockfile_change";

export interface ScanFinding {
  category: FindingCategory;
  severity: Severity;
  /** Path in the new version of the file. */
  filePath: string;
  /** 1-based line number in the new file, when known. */
  line: number | null;
  /** Rule id, stable across releases, e.g. "secret/aws-access-key". */
  ruleId: string;
  message: string;
  /** True when this finding must block the gate on its own. */
  blocking: boolean;
}

export interface ScanResult {
  findings: ScanFinding[];
  blockingCount: number;
  /** Rule-set version; part of the evidence record. */
  scannerVersion: string;
}

/**
 * Scan a unified diff. Only ADDED lines ("+" lines) are scanned.
 * Must be pure: no I/O, no network, no clock. Must never throw on
 * malformed input; return what could be parsed.
 * Secret values must never appear in `message` (redact them).
 */
export type ScanDiff = (unifiedDiff: string) => ScanResult;

// ---------- Model-family registry (owner: Gemini, src/lib/models/) ----------

export type ModelFamily =
  | "anthropic"
  | "amazon-nova"
  | "openai"
  | "mistral"
  | "deepseek"
  | "qwen"
  | "moonshot"
  | "meta-llama"
  | "google"
  | "xai";

/**
 * Map a Bedrock model id or inference-profile id to its family.
 * Strips cross-region prefixes (us., eu., apac., au., jp., global., ...)
 * and version suffixes. Returns null for unknown ids; callers must
 * treat null as "reject", never as a new family.
 */
export type ModelFamilyOf = (bedrockModelId: string) => ModelFamily | null;

export interface AuthorCommitInput {
  /** Full commit message (subject, body, and git trailers). */
  message: string;
  /** GitHub login of the commit author, when available (e.g. "claude[bot]"). */
  authorLogin?: string | null;
  /** Git commit author name, when available. */
  authorName?: string | null;
  /** Git commit author email, when available. */
  authorEmail?: string | null;
  /** GitHub login of the committer, when available. */
  committerLogin?: string | null;
  /** Git committer name, when available. */
  committerName?: string | null;
  /** Git committer email, when available. */
  committerEmail?: string | null;
}

export interface AuthorHintInput {
  /** Commits on the pull request to inspect for trailers and author metadata. */
  commits?: readonly AuthorCommitInput[];
  /** GitHub login of the pull request author, when available. */
  prAuthorLogin?: string | null;
}

export type AuthorHintSource =
  | "co_authored_by"
  | "commit_trailer"
  | "bot_account"
  | "commit_author";

export interface AuthorHintEvidence {
  family: ModelFamily;
  source: AuthorHintSource;
  /** Bounded, sanitized signal that matched (e.g. bot login or trailer line). */
  matched: string;
}

export interface AuthorFamilyHint {
  /**
   * Single detected author model family, or null when no known AI author signal
   * is found or when multiple distinct families conflict.
   */
  family: ModelFamily | null;
  /**
   * All distinct families detected across the supplied commits and PR author
   * (sorted deterministically). When length > 1, `family` is null so callers
   * can surface the conflict or exclude every detected family.
   */
  families: ModelFamily[];
  /**
   * Git trailers and bot/author metadata are self-reported and spoofable.
   * Author-family hints are ALWAYS untrusted; only a repo-configured trusted
   * author record may upgrade trust in the gate/ledger.
   */
  trust: "untrusted";
  /** Structured trace of every signal that matched. */
  evidence: AuthorHintEvidence[];
}

/**
 * Inspect commit trailers (`Co-Authored-By:` and model/agent trailers) and
 * agent bot/author accounts to return an untrusted author-family hint.
 * Must be pure: no I/O, no network, no clock. Must never throw on malformed
 * input.
 */
export type DetectAuthorFamilyHint = (input: AuthorHintInput) => AuthorFamilyHint;

// ---------- Gate evaluator (owner: Claude, src/lib/gate/) ----------

export type EvidenceKind =
  | "ci_check"
  | "secret_scan"
  | "pattern_scan"
  | "model_review"
  | "external_reviewer";

export type EvidenceStatus = "pending" | "running" | "pass" | "fail" | "cancelled";

export interface Evidence {
  kind: EvidenceKind;
  /** CI check name, scanner name, or model family. */
  source: string;
  attemptNum: number;
  status: EvidenceStatus;
  blockingCount: number;
  modelFamily: ModelFamily | null;
}

export type GateDecision = "pass" | "fail" | "pending";

export interface GateResult {
  decision: GateDecision;
  reasons: string[];
}
