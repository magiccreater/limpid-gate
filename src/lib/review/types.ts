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

/** A model behind Bedrock's Converse API (T-008c) or OpenRouter (T-026); faked in tests. */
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
}
