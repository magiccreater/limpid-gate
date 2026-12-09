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
