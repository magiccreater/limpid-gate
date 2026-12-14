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
import { BedrockRuntimeClient, ConverseCommand, type ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import type { ReviewModel, ReviewModelRequest, ReviewModelResponse } from "./types";

/** The one method the adapter needs, so tests can pass a fake client. */
export interface ConverseClient {
  send(command: ConverseCommand, options?: { abortSignal?: AbortSignal }): Promise<ConverseCommandOutput>;
}

export function bedrockReviewModel(client: ConverseClient): ReviewModel {
  return {
    async complete(request: ReviewModelRequest): Promise<ReviewModelResponse> {
      const command = new ConverseCommand({
        modelId: request.modelId,
        system: [{ text: request.system }],
        messages: [{ role: "user", content: [{ text: request.user }] }],
        // No temperature: some reviewer models (e.g. Kimi K3.1) refuse the field. The strict parser, not sampling, keeps verdicts safe.
        inferenceConfig: { maxTokens: request.maxOutputTokens },
      });
      const output = await client.send(command, { abortSignal: request.signal });
      const usage = output.usage;
      if (typeof usage?.inputTokens !== "number" || typeof usage?.outputTokens !== "number") {
        throw new Error(`Bedrock returned no token usage for ${request.modelId}; refusing an unmetered review`);
      }
      const text = (output.output?.message?.content ?? []).map((block) => block.text ?? "").join("");
      // A reply cut off at the token limit is incomplete JSON: the strict parser turns it into an error.
      return { text, usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } };
    },
  };
}

/** The deployed client: no SDK retries, since each review call has its own deadline and a retry would bill again. */
export function bedrockClient(region: string): ConverseClient {
  return new BedrockRuntimeClient({ region, maxAttempts: 1 });
}
