/**
 * Metering a review's model cost (T-008). Prices come from configuration
 * (T-008c fills them from the Bedrock pricing page and measures real calls):
 * a model without a known price is refused, never treated as free.
 */
import type { TokenUsage } from "./types";

/** USD per one million tokens. */
export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

/** A low guess of characters per token, so estimates err high (diffs tokenize densely). */
export const CHARS_PER_TOKEN = 3;

/**
 * The most a call with this prompt can be billed: every prompt character as input and the full
 * output allowance. Used to reserve budget, and to meter a call that failed after it was sent
 * (Bedrock may bill a timed-out or aborted call, and it returns no usage for it).
 */
export function worstCaseUsage(promptChars: number, maxOutputTokens: number): TokenUsage {
  return { inputTokens: Math.ceil(promptChars / CHARS_PER_TOKEN), outputTokens: maxOutputTokens };
}

export function priceOf(prices: PriceTable, modelId: string): ModelPrice {
  const price = prices[modelId];
  if (!price || !(price.inputPerMillion >= 0) || !(price.outputPerMillion >= 0)) {
    throw new Error(`no price configured for reviewer model ${modelId}; refusing to run it unmetered`);
  }
  return price;
}

export function costUsd(usage: TokenUsage, price: ModelPrice): number {
  const raw = (usage.inputTokens * price.inputPerMillion + usage.outputTokens * price.outputPerMillion) / 1_000_000;
  return Math.round(raw * 1e6) / 1e6; // the ledger stores 6 decimals
}

/** Parse LIMPID_MODEL_PRICES: {"<model id>": {"inputPerMillion": n, "outputPerMillion": n}, ...}. */
export function parsePriceTable(value: string | undefined): PriceTable {
  if (!value?.trim()) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("LIMPID_MODEL_PRICES is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("LIMPID_MODEL_PRICES must be a JSON object");
  const table: Record<string, ModelPrice> = {};
  for (const [id, p] of Object.entries(raw as Record<string, unknown>)) {
    const price = p as Partial<ModelPrice>;
    if (typeof price?.inputPerMillion !== "number" || typeof price?.outputPerMillion !== "number" || price.inputPerMillion < 0 || price.outputPerMillion < 0) {
      throw new Error(`LIMPID_MODEL_PRICES has an invalid price for ${id}`);
    }
    table[id] = { inputPerMillion: price.inputPerMillion, outputPerMillion: price.outputPerMillion };
  }
  return table;
}
