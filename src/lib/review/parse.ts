/**
 * Strict parsing of a reviewer's answer (T-008). Model output is untrusted:
 * anything that isn't exactly one JSON object of the review schema (at most
 * one code fence around it) is an error, which the gate counts as a failure,
 * never a pass (adversarial test 8). A "pass" that carries a blocking finding
 * is turned into a "fail".
 */
import type { ReviewFinding, ReviewSeverity, ReviewVerdict } from "./types";

export const MAX_ANSWER_CHARS = 100_000;
export const MAX_FINDINGS = 50;
const MAX_SUMMARY = 1_000;
const MAX_TITLE = 200;
const MAX_DETAIL = 2_000;
const MAX_PATH = 500;
const SEVERITIES: ReviewSeverity[] = ["critical", "high", "medium", "low"];

export type ParseResult = { ok: true; verdict: ReviewVerdict } | { ok: false; error: string };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The JSON object in an answer, without the code fence around it, or null. */
export function answerBody(text: string): string | null {
  const t = text.trim();
  const fenced = /^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/.exec(t);
  const body = fenced ? fenced[1].trim() : t;
  return body.startsWith("{") && body.endsWith("}") ? body : null;
}

function finding(raw: unknown, i: number): ReviewFinding | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `finding ${i} is not an object`;
  const f = raw as Record<string, unknown>;
  const extra = Object.keys(f).filter((k) => !["severity", "file", "line", "title", "detail", "blocking"].includes(k));
  if (extra.length) return `finding ${i} has unknown fields: ${extra.join(", ")}`;
  if (!SEVERITIES.includes(f.severity as ReviewSeverity)) return `finding ${i} has an invalid severity`;
  if (f.file !== null && typeof f.file !== "string") return `finding ${i} has an invalid file`;
  if (f.line !== null && !(Number.isInteger(f.line) && (f.line as number) >= 1)) return `finding ${i} has an invalid line`;
  if (typeof f.title !== "string" || !f.title.trim()) return `finding ${i} has no title`;
  if (typeof f.detail !== "string") return `finding ${i} has an invalid detail`;
  if (typeof f.blocking !== "boolean") return `finding ${i} has an invalid blocking flag`;
  return {
    severity: f.severity as ReviewSeverity,
    file: f.file === null ? null : clip(f.file as string, MAX_PATH),
    line: f.line as number | null,
    title: clip(f.title, MAX_TITLE),
    detail: clip(f.detail, MAX_DETAIL),
    blocking: f.blocking,
  };
}

export function parseVerdict(text: string): ParseResult {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "empty answer" };
  if (text.length > MAX_ANSWER_CHARS) return { ok: false, error: `answer longer than ${MAX_ANSWER_CHARS} characters` };
  const body = answerBody(text);
  if (!body) return { ok: false, error: "answer is not a single JSON object" };
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, error: "answer is not valid JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "answer is not a JSON object" };
  const obj = raw as Record<string, unknown>;
  const extra = Object.keys(obj).filter((k) => !["verdict", "summary", "findings"].includes(k));
  if (extra.length) return { ok: false, error: `answer has unknown fields: ${extra.join(", ")}` };
  if (obj.verdict !== "pass" && obj.verdict !== "fail") return { ok: false, error: "verdict must be \"pass\" or \"fail\"" };
  if (typeof obj.summary !== "string") return { ok: false, error: "summary must be a string" };
  if (!Array.isArray(obj.findings)) return { ok: false, error: "findings must be an array" };
  if (obj.findings.length > MAX_FINDINGS) return { ok: false, error: `more than ${MAX_FINDINGS} findings` };

  const findings: ReviewFinding[] = [];
  for (let i = 0; i < obj.findings.length; i++) {
    const f = finding(obj.findings[i], i);
    if (typeof f === "string") return { ok: false, error: f };
    findings.push(f);
  }
  // A pass can't carry a blocking finding.
  const verdict = obj.verdict === "pass" && findings.some((f) => f.blocking) ? "fail" : obj.verdict;
  return { ok: true, verdict: { verdict, summary: clip(obj.summary, MAX_SUMMARY), findings } };
}
