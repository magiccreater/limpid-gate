/**
 * Types shared by the reviewer core (T-008). Model output is untrusted: it
 * only becomes a `ReviewVerdict` after `parseVerdict` has checked it.
 */
import type { ModelFamily } from "../contracts";

export type ReviewSeverity = "critical" | "high" | "medium" | "low";

export interface ReviewFinding {
  severity: ReviewSeverity;
  /** Path in the new version of the file, when the reviewer named one. */
  file: string | null;
  line: number | null;
  title: string;
  detail: string;
  /** True when this finding alone must fail the review. */
  blocking: boolean;
}

export interface ReviewVerdict {
  verdict: "pass" | "fail";
  summary: string;
  findings: ReviewFinding[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ReviewModelRequest {
  modelId: string;
  system: string;
  user: string;
  maxOutputTokens: number;
  /** Aborted at the call's timeout or the run's deadline. */
  signal: AbortSignal;
}

export interface ReviewModelResponse {
  /** Provider interruption or rejected preflight. Never interpret the text as a verdict. */
  error?: string;
  text: string;
  usage: TokenUsage;
}

/**
 * The service gave no answer: over its limit, down, refusing the key, or too slow. Never thrown for a reply,
 * however bad: a backup may step in for silence, not for a verdict or invalid output.
 */
export class ReviewerUnavailable extends Error {}

/** A model behind Bedrock's Converse API (T-008c) or a hosted chat API (T-026); faked in tests. */
export interface ReviewModel {
  /** Reserve the full input window when a provider cannot count the prompt. */
  inputCeiling?(modelId: string): number | undefined;
  /** Output tokens one call may use, when the default is too few (a model that always reasons first). */
  outputCeiling?(modelId: string): number | undefined;
  /** How long one call may take, when the default is too short. */
  timeoutMs?(modelId: string): number | undefined;
  /** True when the host can't be held to zero retention, so only public code may be sent. */
  publicOnly?(modelId: string): boolean;
  complete(request: ReviewModelRequest): Promise<ReviewModelResponse>;
}

/** An allow-listed reviewer model and the family the server-side registry gives it. */
export interface Reviewer {
  modelId: string;
  family: ModelFamily;
  /** Models of the same family, tried in order when the one before is unavailable (T-026). */
  backups?: readonly string[];
}

/** The reviewer's own model, then its backups. */
export const candidatesOf = (r: Reviewer): string[] => [r.modelId, ...(r.backups ?? [])];
