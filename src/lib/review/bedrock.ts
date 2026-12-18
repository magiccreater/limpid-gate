/**
 * The reviewer model client (T-008c): Bedrock's Converse API, which takes the
 * same request for every model family, so one adapter serves all reviewers.
 *
 * Live check, 2026-12-14: Qwen3 Coder, Nova Pro, Kimi, GLM-5 and DeepSeek V3.2
 * answer through it; Kimi K3.1 refuses `temperature`, so none is sent.
 *
 * Server-side only. Credentials come from the AWS SDK's default chain: the
 * Amplify environment's role when deployed, your profile locally. The app's
 * Bedrock integration (`reviewer_models`) sets BEDROCK_REGION and scopes the
 * role's session policy to Bedrock model invocation.
 *
 * What comes back is untrusted text: `reviewChunk` parses it strictly. A reply
 * without usage is refused, so no call goes unmetered.
 */
import { BedrockRuntimeClient, ConverseCommand, CountTokensCommand, type ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import { callTokenBound } from "./cost";
import type { ReviewModel, ReviewModelRequest, ReviewModelResponse } from "./types";

// Bedrock CountTokens rejected both preview IDs on 2026-12-18. Reserve
// the full published window per call, rounding K up to 1024 tokens.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-pro.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-qwen-qwen3-coder-480b-a35b-instruct.html
function inputCeiling(id: string) {
  if (id === "apac.amazon.nova-pro-v1:0") return 300 * 1024;
  if (id === "qwen.qwen3-coder-480b-a35b-v1:0") return 256 * 1024;
  return undefined;
}

export interface ConverseClient {
  /** Always present on the deployed client. Offline test doubles can omit it. */
  countInput?(command: ConverseCommand, options: { abortSignal: AbortSignal }): Promise<number | undefined>;
  send(command: ConverseCommand, options?: { abortSignal?: AbortSignal }): Promise<ConverseCommandOutput>;
}

export function bedrockReviewModel(client: ConverseClient): ReviewModel {
  return {
    inputCeiling,
    async complete(request: ReviewModelRequest): Promise<ReviewModelResponse> {
      const command = new ConverseCommand({
        modelId: request.modelId,
        system: [{ text: request.system }],
        messages: [{ role: "user", content: [{ text: request.user }] }],
        // No temperature: some reviewer models (e.g. Kimi K3.1) refuse the field. The strict parser, not sampling, keeps verdicts safe.
        inferenceConfig: { maxTokens: request.maxOutputTokens },
      });
      const options = { abortSignal: request.signal };
      if (!inputCeiling(request.modelId) && client.countInput) {
        const count = await client.countInput(command, options).catch(() => undefined);
        const bound = callTokenBound(request.system, request.user, request.maxOutputTokens);
        if (request.signal.aborted || count === undefined || !Number.isSafeInteger(count) || count <= 0 || count > bound.inputTokens) {
          return { text: "", error: "Cannot verify the request fits its token reservation", usage: { inputTokens: 0, outputTokens: 0 } };
        }
      }
      const output = await client.send(command, options);
      const usage = output.usage;
      if (typeof usage?.inputTokens !== "number" || typeof usage?.outputTokens !== "number") {
        throw new Error(`Bedrock returned no token usage for ${request.modelId}; refusing an unmetered review`);
      }
      if (![usage.inputTokens, usage.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error("Bedrock returned invalid token usage");
      }
      if (output.stopReason !== "end_turn") {
        return { text: "", error: "Incomplete Bedrock review: " + (output.stopReason ?? "missing stop reason"),
          usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } };
      }
      const text = (output.output?.message?.content ?? []).map((block) => block.text ?? "").join("");
      return { text, usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } };
    },
  };
}

/** The deployed client: no SDK retries, since each review call has its own deadline and a retry would bill again. */
export function bedrockClient(region: string): Required<ConverseClient> {
  const client = new BedrockRuntimeClient({ region, maxAttempts: 1 });
  return {
    async countInput(command, options) {
      const { modelId, system, messages } = command.input;
      const count = await client.send(new CountTokensCommand({ modelId, input: { converse: { system, messages } } }), options);
      return count.inputTokens;
    },
    send: (command, options) => client.send(command, options),
  };
}
