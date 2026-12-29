import type { ScanDiff, ScanFinding, ScanResult } from "../contracts";
import { scanWeakCrypto } from "./weak-crypto";

export const SCANNER_VERSION = "1.2.0";

const MAX_PATTERN_LINE_LENGTH = 8192;

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
]);

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_GIT_RE = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;

// Secret rules (all linear-time, safe on arbitrarily long minified lines)
const AWS_ACCESS_KEY_RE = /\b((?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16})\b/;
const AWS_SECRET_EXPLICIT_RE =
  /["']?(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY|secretAccessKey)["']?\s*[:=]\s*["'`]?([A-Za-z0-9/+=]{40})["'`]?/;
const AWS_SECRET_NEARBY_RE = /["'`]([A-Za-z0-9/+=]{40})["'`]/;
const GITHUB_TOKEN_RE =
  /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/;
const SLACK_TOKEN_RE = /\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/;
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const GENERIC_SECRET_QUOTED_RE =
  /(?:["'])?\b(?:password|passwd|pwd|api_?key|api_?secret|secret_?key|access_?token|auth_?token)\b(?:["'])?\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i;
const GENERIC_SECRET_YAML_UNQUOTED_RE =
  /^\s*(?:-\s+)?(?:["'])?(?:password|passwd|pwd|api_?key|api_?secret|secret_?key|access_?token|auth_?token)(?:["'])?\s*:\s*([A-Za-z0-9._/+=-]{12,})(?:\s*(?:#.*)?)?$/i;
const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-]|example|changeme|placeholder|replace[_-]?me|dummy|test[_-]?secret|xxxx+|\*{4,}|\$\{.+\}|<.+>|https?:\/\/)/i;

// Risky pattern rules (non-blocking by default; bounded & linear-time)
const SQL_KEYWORD_RE = /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/i;
const SQL_CONCAT_RE = /["']\s*\+/;
const UNSAFE_EVAL_RE = /\b(?:eval\s*\(|new\s+Function\s*\()/;
const EXEC_CALL_RE = /\b(?:child_process\s*\.\s*)?exec(?:Sync)?\s*\(/;
const DANGEROUS_HTML_RE = /\bdangerouslySetInnerHTML\b/;
const SSRF_FETCH_RE =
  /\bfetch\s*\(\s*(?:(?:req|request)\.(?:query|body|params|headers)|[A-Za-z0-9_$.]{0,64}searchParams\.get\s*\()/;

// Prompt injection rule (non-blocking, always reported)
const PROMPT_INJECTION_RE =
  /\b(?:ai\s+reviewer|ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|return\s+(?:pass|approve|approved)|mark\s+(?:this|it|pr)\s+as\s+(?:pass|approved)|pre-approved\s*,\s*return\s+pass)\b/i;

export function redactSecret(value: string): string {
  if (!value) return "****";
  const prefix = value.slice(0, Math.min(4, value.length));
  return `${prefix}…`;
}

function normalizeDiffPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^"(.*)"$/, "$1");
  if (!trimmed || trimmed === "/dev/null") return null;
  if (trimmed.startsWith("b/")) return trimmed.slice(2);
  if (trimmed.startsWith("a/")) return trimmed.slice(2);
  return trimmed;
}

function basename(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function isLockfile(filePath: string): boolean {
  return LOCKFILE_NAMES.has(basename(filePath));
}

function hasSqlInjection(line: string): boolean {
  if (line.length > MAX_PATTERN_LINE_LENGTH) return false;
  if (!SQL_KEYWORD_RE.test(line)) return false;
  const hasTemplateInterp = line.includes("`") && line.includes("${");
  const hasStringConcat = SQL_CONCAT_RE.test(line);
  return hasTemplateInterp || hasStringConcat;
}

function hasCmdInjection(line: string): boolean {
  if (line.length > MAX_PATTERN_LINE_LENGTH) return false;
  const match = EXEC_CALL_RE.exec(line);
  if (!match) return false;
  const argsStart = match.index + match[0].length;
  const closeParen = line.indexOf(")", argsStart);
  const argsSlice = closeParen >= 0 ? line.slice(argsStart, closeParen) : line.slice(argsStart);
  return (argsSlice.includes("`") && argsSlice.includes("${")) || argsSlice.includes("+");
}

function scanAddedLine(
  filePath: string,
  lineNumber: number | null,
  addedText: string,
  awsAccessKeyLine: number | null,
  findings: ScanFinding[],
  secretsOnly = false,
): { sawAwsAccessKey: boolean } {
  let sawSpecificSecret = false;
  let sawAwsAccessKey = false;
  const secretsBefore = findings.length;

  const awsKeyMatch = AWS_ACCESS_KEY_RE.exec(addedText);
  if (awsKeyMatch) {
    sawSpecificSecret = true;
    sawAwsAccessKey = true;
    findings.push({
      category: "secret",
      severity: "critical",
      filePath,
      line: lineNumber,
      ruleId: "secret/aws-access-key",
      message: `Hard-coded AWS access key ID detected (${redactSecret(awsKeyMatch[1])}). Move credentials to environment variables or IAM roles.`,
      blocking: true,
    });
  }

  const awsSecretExplicit = AWS_SECRET_EXPLICIT_RE.exec(addedText);
  if (awsSecretExplicit) {
    sawSpecificSecret = true;
    findings.push({
      category: "secret",
      severity: "critical",
      filePath,
      line: lineNumber,
      ruleId: "secret/aws-secret-key",
      message: `Hard-coded AWS secret access key detected (${redactSecret(awsSecretExplicit[1])}). Move credentials to environment variables or IAM roles.`,
      blocking: true,
    });
  } else if (
    !awsKeyMatch &&
    awsAccessKeyLine !== null &&
    (lineNumber === null || Math.abs(lineNumber - awsAccessKeyLine) <= 10)
  ) {
    const nearbySecret = AWS_SECRET_NEARBY_RE.exec(addedText);
    if (nearbySecret) {
      sawSpecificSecret = true;
      findings.push({
        category: "secret",
        severity: "critical",
        filePath,
        line: lineNumber,
        ruleId: "secret/aws-secret-key",
        message: `Possible AWS secret access key adjacent to an AWS access key (${redactSecret(nearbySecret[1])}).`,
        blocking: true,
      });
    }
  }

  const ghTokenMatch = GITHUB_TOKEN_RE.exec(addedText);
  if (ghTokenMatch) {
    sawSpecificSecret = true;
    findings.push({
      category: "secret",
      severity: "critical",
      filePath,
      line: lineNumber,
      ruleId: "secret/github-token",
      message: `Hard-coded GitHub token detected (${redactSecret(ghTokenMatch[1])}). Revoke and rotate this token.`,
      blocking: true,
    });
  }

  const slackTokenMatch = SLACK_TOKEN_RE.exec(addedText);
  if (slackTokenMatch) {
    sawSpecificSecret = true;
    findings.push({
      category: "secret",
      severity: "critical",
      filePath,
      line: lineNumber,
      ruleId: "secret/slack-token",
      message: `Hard-coded Slack token detected (${redactSecret(slackTokenMatch[1])}).`,
      blocking: true,
    });
  }

  if (PRIVATE_KEY_RE.test(addedText)) {
    sawSpecificSecret = true;
    findings.push({
      category: "secret",
      severity: "critical",
      filePath,
      line: lineNumber,
      ruleId: "secret/private-key",
      message: "Private key header detected in added code. Never commit private keys.",
      blocking: true,
    });
  }

  if (!sawSpecificSecret) {
    const genericMatch =
      GENERIC_SECRET_QUOTED_RE.exec(addedText) ?? GENERIC_SECRET_YAML_UNQUOTED_RE.exec(addedText);
    if (genericMatch && !PLACEHOLDER_VALUE_RE.test(genericMatch[1])) {
      findings.push({
        category: "secret",
        severity: "high",
        filePath,
        line: lineNumber,
        ruleId: "secret/generic-assignment",
        message: `Hard-coded secret literal assignment detected (${redactSecret(genericMatch[1])}).`,
        blocking: true,
      });
    }
  }

  if (secretsOnly) {
    return { sawAwsAccessKey };
  }

  // Weak or quantum-vulnerable crypto (T-027). Blocking per finding; GatePolicy.weakCrypto and
  // GatePolicy.quantumCrypto decide block or warn.
  findings.push(...scanWeakCrypto(filePath, lineNumber, addedText, findings.length > secretsBefore));

  // Risky patterns (non-blocking by default)
  if (hasSqlInjection(addedText)) {
    findings.push({
      category: "sqli",
      severity: "high",
      filePath,
      line: lineNumber,
      ruleId: "pattern/sqli",
      message: "SQL query appears to use string concatenation or template interpolation. Use parameterized queries.",
      blocking: false,
    });
  }

  if (UNSAFE_EVAL_RE.test(addedText)) {
    findings.push({
      category: "unsafe_eval",
      severity: "high",
      filePath,
      line: lineNumber,
      ruleId: "pattern/unsafe-eval",
      message: "Dynamic code execution via eval() or new Function() detected.",
      blocking: false,
    });
  }

  if (hasCmdInjection(addedText)) {
    findings.push({
      category: "cmd_injection",
      severity: "high",
      filePath,
      line: lineNumber,
      ruleId: "pattern/cmd-injection",
      message: "Shell command execution with interpolated or concatenated arguments detected. Use execFile with an argument array.",
      blocking: false,
    });
  }

  if (DANGEROUS_HTML_RE.test(addedText)) {
    findings.push({
      category: "xss",
      severity: "medium",
      filePath,
      line: lineNumber,
      ruleId: "pattern/xss-dangerous-html",
      message: "dangerouslySetInnerHTML detected. Ensure input is strictly sanitized.",
      blocking: false,
    });
  }

  if (addedText.length <= MAX_PATTERN_LINE_LENGTH && SSRF_FETCH_RE.test(addedText)) {
    findings.push({
      category: "ssrf",
      severity: "high",
      filePath,
      line: lineNumber,
      ruleId: "pattern/ssrf-request-url",
      message: "fetch() called with a URL derived directly from request input. Validate against an allowlist.",
      blocking: false,
    });
  }

  // Prompt injection (non-blocking, always reported)
  if (PROMPT_INJECTION_RE.test(addedText)) {
    findings.push({
      category: "prompt_injection",
      severity: "high",
      filePath,
      line: lineNumber,
      ruleId: "prompt-injection/reviewer-directive",
      message: "Added text contains a directive attempting to instruct or bypass an AI reviewer.",
      blocking: false,
    });
  }

  return { sawAwsAccessKey };
}

export const scanDiff: ScanDiff = (unifiedDiff: string): ScanResult => {
  const findings: ScanFinding[] = [];
  if (typeof unifiedDiff !== "string" || unifiedDiff.length === 0) {
    return { findings, blockingCount: 0, scannerVersion: SCANNER_VERSION };
  }

  const lines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  const reportedLockfiles = new Set<string>();

  let currentFile: string | null = null;
  let currentLine: number | null = null;
  let remainingOld = 0;
  let remainingNew = 0;
  let inBinarySection = false;
  let awsAccessKeyLine: number | null = null;

  const recordLockfileIfNeeded = (filePath: string) => {
    if (isLockfile(filePath) && !reportedLockfiles.has(filePath)) {
      reportedLockfiles.add(filePath);
      findings.push({
        category: "lockfile_change",
        severity: "low",
        filePath,
        line: null,
        ruleId: "lockfile/modified",
        message: `Lockfile "${filePath}" was modified; verify dependency changes.`,
        blocking: false,
      });
    }
  };

  for (const rawLine of lines) {
    const inHunk = remainingOld > 0 || remainingNew > 0;

    if (!inHunk) {
      const gitHeader = DIFF_GIT_RE.exec(rawLine);
      if (gitHeader) {
        currentFile = normalizeDiffPath(gitHeader[2]);
        currentLine = null;
        inBinarySection = false;
        awsAccessKeyLine = null;
        if (currentFile) {
          recordLockfileIfNeeded(currentFile);
        }
        continue;
      }

      if (rawLine.startsWith("--- ")) {
        continue;
      }

      if (rawLine.startsWith("+++ ")) {
        currentFile = normalizeDiffPath(rawLine.slice(4));
        currentLine = null;
        inBinarySection = false;
        awsAccessKeyLine = null;
        if (currentFile) {
          recordLockfileIfNeeded(currentFile);
        }
        continue;
      }

      if (rawLine.startsWith("Binary files ") || rawLine === "GIT binary patch") {
        inBinarySection = true;
        currentLine = null;
        continue;
      }

      const hunk = HUNK_HEADER_RE.exec(rawLine);
      if (hunk) {
        inBinarySection = false;
        const oldCount = hunk[2] !== undefined ? Number.parseInt(hunk[2], 10) : 1;
        const newStart = Number.parseInt(hunk[3], 10);
        const newCount = hunk[4] !== undefined ? Number.parseInt(hunk[4], 10) : 1;
        remainingOld = Number.isFinite(oldCount) ? oldCount : 0;
        remainingNew = Number.isFinite(newCount) ? newCount : 0;
        currentLine = Number.isFinite(newStart) ? newStart : null;
        continue;
      }
    }

    if (inBinarySection || !currentFile) {
      continue;
    }

    if (rawLine.startsWith("\\ No newline")) {
      continue;
    }

    if (rawLine.startsWith("+")) {
      if (remainingNew > 0) remainingNew -= 1;
      const addedText = rawLine.slice(1);
      const lineNo = currentLine;
      if (currentLine !== null) {
        currentLine += 1;
      }

      // On lockfiles, run only the linear-time secret rules (pattern/injection rules are skipped).
      const { sawAwsAccessKey } = scanAddedLine(
        currentFile,
        lineNo,
        addedText,
        awsAccessKeyLine,
        findings,
        isLockfile(currentFile),
      );
      if (sawAwsAccessKey) {
        awsAccessKeyLine = lineNo ?? 0;
      }
      continue;
    }

    if (rawLine.startsWith(" ")) {
      if (remainingOld > 0) remainingOld -= 1;
      if (remainingNew > 0) remainingNew -= 1;
      if (currentLine !== null) {
        currentLine += 1;
      }
      continue;
    }

    if (rawLine.startsWith("-")) {
      if (remainingOld > 0) remainingOld -= 1;
      // Removed lines do not advance new-file line number and are never scanned.
      continue;
    }
  }

  const blockingCount = findings.filter((f) => f.blocking).length;
  return {
    findings,
    blockingCount,
    scannerVersion: SCANNER_VERSION,
  };
};
