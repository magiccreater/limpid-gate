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
  | "lockfile_change"
  | "weak_crypto"
  | "quantum_crypto";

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
  | "xai"
  | "zai"
  | "nvidia";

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

/** The evidence source of the weak-crypto scan: its own `pattern_scan` stream, judged by `GatePolicy.weakCrypto`. */
export const WEAK_CRYPTO_SOURCE = "limpid-crypto";
/** The evidence source of the quantum-vulnerable crypto scan (RSA, elliptic-curve, Diffie-Hellman), judged by `GatePolicy.quantumCrypto`. */
export const QUANTUM_CRYPTO_SOURCE = "limpid-quantum";

export type EvidenceKind =
  | "ci_check"
  | "secret_scan"
  | "pattern_scan"
  | "model_review"
  | "external_reviewer";

/** Matches `evidence.status` in the ledger. `error` (a timeout, invalid output) counts as a failure. */
export type EvidenceStatus = "pending" | "running" | "pass" | "fail" | "error";

/** One attempt of one piece of evidence, for the revision being judged. */
export interface Evidence {
  kind: EvidenceKind;
  /** CI check name, scanner name, or model family. */
  source: string;
  /** The GitHub App that produced a CI check; a check is identified by (producer, name). Null for other kinds. */
  producerAppId: number | null;
  /** Assigned by the ledger; only the highest one of a (kind, producer, source) counts. */
  attemptNum: number;
  status: EvidenceStatus;
  blockingCount: number;
  modelFamily: ModelFamily | null;
  /** The reviewer model's id (model_review only), so the gate can require the configured reviewers. */
  modelId?: string | null;
  /** False for a late result stored for audit only (e.g. an older CI run recorded after a newer one). */
  counts: boolean;
}

/** The rules a revision is judged by. Its hash is the revision's policy version. */
export interface GatePolicy {
  /** CI checks that must pass, trusted by (producer app id, check name). */
  requiredCiChecks: { appId: number; name: string }[];
  /** "block": the secret scan must run and find nothing blocking. */
  secretScan: "block" | "off";
  /** "block": a blocking pattern finding fails the gate. "warn": shown, never blocks. */
  patternScan: "block" | "warn" | "off";
  /**
   * Broken cryptography in added lines (MD5, SHA-1, hard-coded keys), recorded as the `pattern_scan` stream from WEAK_CRYPTO_SOURCE. "block": a finding fails the
   * gate. "warn": shown, never blocks. Absent means "off", so older policies keep their version.
   */
  weakCrypto?: "block" | "warn" | "off";
  /**
   * Quantum-vulnerable cryptography in added lines (RSA, elliptic-curve and Diffie-Hellman), recorded as the
   * `pattern_scan` stream from QUANTUM_CRYPTO_SOURCE. Same values as `weakCrypto`; the server sets "warn", because
   * ordinary code (an RS256 token, an Ed25519 key) still needs these. Absent means "off".
   */
  quantumCrypto?: "block" | "warn" | "off";
  /** Distinct model families whose latest review must pass. 0 turns model review off. */
  minModelFamilies: number;
  /**
   * The configured reviewer model ids. When set, only reviews by these models count, and the list is part
   * of the policy version, so replacing a reviewer starts a new revision. Absent: any allow-listed model.
   */
  reviewerModels?: string[];
  /** Server-resolved author for independent review. Null means unverified. Omitted on legacy and CI-only policies. */
  authorFamily?: ModelFamily | null;
  /** A human must sign off on this exact revision before the gate passes. */
  humanSignoff: boolean;
}

export type GateDecision = "pass" | "fail" | "pending";

export interface GateResult {
  decision: GateDecision;
  reasons: string[];
}

export interface GateInput {
  policy: GatePolicy;
  /** Every attempt recorded for the current revision (older revisions are never passed in). */
  evidence: Evidence[];
  signedOff: boolean;
}

/** Pure: no I/O, no clock. */
export type EvaluateGate = (input: GateInput) => GateResult;
