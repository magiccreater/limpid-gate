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

// ---------- Gate evaluator (owner: Claude, src/lib/gate/) ----------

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
  /** Distinct model families whose latest review must pass. 0 turns model review off. */
  minModelFamilies: number;
  /**
   * The configured reviewer model ids. When set, only reviews by these models count, and the list is part
   * of the policy version, so replacing a reviewer starts a new revision. Absent: any allow-listed model.
   */
  reviewerModels?: string[];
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
