import type { ScanDiff, ScanFinding, ScanResult } from "../contracts";

export const SCANNER_VERSION = "1.0.0";

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
]);

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const DIFF_GIT_RE = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;

// Secret rules
const AWS_ACCESS_KEY_RE = /\b((?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16})\b/;
const AWS_SECRET_EXPLICIT_RE =
  /(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY|secretAccessKey)\s*[:=]\s*["'`]([A-Za-z0-9/+=]{40})["'`]/;
const AWS_SECRET_NEARBY_RE = /["'`]([A-Za-z0-9/+=]{40})["'`]/;
const GITHUB_TOKEN_RE =
  /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/;
const SLACK_TOKEN_RE = /\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/;
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const GENERIC_SECRET_ASSIGN_RE =
  /\b(?:password|passwd|pwd|api_?key|api_?secret|secret_?key|access_?token|auth_?token)\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i;
const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-]|example|changeme|placeholder|replace[_-]?me|dummy|test[_-]?secret|xxxx+|\*{4,}|\$\{.+\}|<.+>)/i;

// Risky pattern rules (non-blocking by default)
const SQLI_TEMPLATE_RE =
  /`[^`]*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^`]*\$\{[^}]+\}[^`]*`/i;
const SQLI_CONCAT_RE =
  /["'][^"']*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"']*["']\s*\+/i;
const UNSAFE_EVAL_RE = /\b(?:eval\s*\(|new\s+Function\s*\()/;
const CMD_INJECTION_RE =
  /\b(?:child_process\s*\.\s*)?exec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{[^}]+\}[^`]*`|[^)]*\+)/;
const DANGEROUS_HTML_RE = /\bdangerouslySetInnerHTML\b/;
const SSRF_FETCH_RE =
  /\bfetch\s*\(\s*(?:(?:req|request)\.(?:query|body|params|headers)|[^)]*searchParams\.get\s*\()/;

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

function scanAddedLine(
  filePath: string,
  lineNumber: number | null,
  addedText: string,
  awsAccessKeyLine: number | null,
  findings: ScanFinding[],
): { sawAwsAccessKey: boolean } {
  let sawSpecificSecret = false;
  let sawAwsAccessKey = false;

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
    const genericMatch = GENERIC_SECRET_ASSIGN_RE.exec(addedText);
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

  // Risky patterns (non-blocking by default)
  if (SQLI_TEMPLATE_RE.test(addedText) || SQLI_CONCAT_RE.test(addedText)) {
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

  if (CMD_INJECTION_RE.test(addedText)) {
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

  if (SSRF_FETCH_RE.test(addedText)) {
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
      const parsed = Number.parseInt(hunk[1], 10);
      currentLine = Number.isFinite(parsed) ? parsed : null;
      continue;
    }

    if (inBinarySection || !currentFile) {
      continue;
    }

    if (rawLine.startsWith("\\ No newline")) {
      continue;
    }

    if (rawLine.startsWith("+")) {
      const addedText = rawLine.slice(1);
      const lineNo = currentLine;
      if (currentLine !== null) {
        currentLine += 1;
      }

      // Skip scanning lockfile contents line-by-line (already flagged as lockfile/modified).
      if (isLockfile(currentFile)) {
        continue;
      }

      const { sawAwsAccessKey } = scanAddedLine(
        currentFile,
        lineNo,
        addedText,
        awsAccessKeyLine,
        findings,
      );
      if (sawAwsAccessKey) {
        awsAccessKeyLine = lineNo ?? 0;
      }
      continue;
    }

    if (rawLine.startsWith(" ")) {
      if (currentLine !== null) {
        currentLine += 1;
      }
      continue;
    }

    // Removed lines ("-") do not advance new-file line number and are never scanned.
  }

  const blockingCount = findings.filter((f) => f.blocking).length;
  return {
    findings,
    blockingCount,
    scannerVersion: SCANNER_VERSION,
  };
};
