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

/** Tokens a provider may add around a prompt (role markers, chat template), per call. */
export const CALL_OVERHEAD_TOKENS = 256;

/**
 * The most tokens one call can be billed for. Input: the prompt's UTF-8 bytes plus the per-call
 * allowance, since the reviewers' tokenizers (byte-level BPE, or byte fallback) never produce more
 * tokens than bytes. Output: the maxTokens the provider enforces. Reservations use this, so the
 * actual cost of a review can't exceed what it reserved; a call sent but never answered is metered at it.
 */
export function callTokenBound(system: string, user: string, maxOutputTokens: number): TokenUsage {
  return { inputTokens: Buffer.byteLength(system, "utf8") + Buffer.byteLength(user, "utf8") + CALL_OVERHEAD_TOKENS, outputTokens: maxOutputTokens };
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
