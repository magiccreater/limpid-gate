/**
 * `.limpid.yml`: the repository's own gate rules (T-013).
 *
 * It is read from the tip of the PR's BASE branch, never from the PR, so a
 * pull request can't relax the rules that judge it. Its values become part of
 * the policy version, so changing it starts a new revision (adversarial test
 * 10). A file we can't fully understand is invalid, and an invalid file keeps
 * the gate closed: a typo must never silently drop a rule.
 *
 * It can choose the required GitHub Actions checks and name the author. For
 * everything else it can only add to what the server requires.
 */
import { parse } from "yaml";
import type { ModelFamily } from "../contracts";

export const POLICY_FILE = ".limpid.yml";
export const MAX_POLICY_BYTES = 16_384;
/** GitHub Actions: the only producer a policy file can name checks from. */
export const GITHUB_ACTIONS_APP_ID = 15368;
const MAX_CHECKS = 20;

const FAMILIES = {
  anthropic: true, "amazon-nova": true, openai: true, mistral: true, deepseek: true,
  qwen: true, moonshot: true, "meta-llama": true, google: true, xai: true, zai: true, nvidia: true,
} satisfies Record<ModelFamily, true>;

export interface RepoPolicy {
  /** GitHub Actions check names that must pass; replaces the server's default list. */
  requiredCiChecks?: string[];
  /** Who writes this repository's code, as its maintainers declare on the protected branch. */
  author?: ModelFamily | "human";
  minModelFamilies?: number;
  riskyPatterns?: "warn" | "block";
  /** MD5, SHA-1 and hard-coded keys (T-027). Can raise the server's setting, never lower it. */
  weakCrypto?: "warn" | "block";
  /** RSA, elliptic-curve and Diffie-Hellman (T-027). Can raise the server's setting, never lower it. */
  quantumCrypto?: "warn" | "block";
  humanSignoff?: boolean;
}

export type RepoPolicyFile = { kind: "none" } | { kind: "ok"; policy: RepoPolicy } | { kind: "invalid"; error: string };

class PolicyError extends Error {}

function fields(value: unknown, where: string, allowed: string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new PolicyError(`${where} must be a mapping`);
  const unknown = Object.keys(value).find((k) => !allowed.includes(k));
  if (unknown !== undefined) throw new PolicyError(`unknown key ${JSON.stringify(unknown.slice(0, 40))} in ${where}`);
  return value as Record<string, unknown>;
}

function read(text: string): RepoPolicy {
  if (Buffer.byteLength(text) > MAX_POLICY_BYTES) throw new PolicyError(`the file is larger than ${MAX_POLICY_BYTES} bytes`);
  let doc: unknown;
  try {
    // "error" hides warnings only; "silent" would also swallow errors such as duplicate keys.
    doc = parse(text, { maxAliasCount: 0, logLevel: "error" });
  } catch {
    throw new PolicyError("it isn't valid YAML");
  }
  const root = fields(doc, "the file", ["version", "required_ci_checks", "author", "model_reviews", "scans", "human_signoff"]);
  if (root.version !== 1) throw new PolicyError("version must be 1");
  const policy: RepoPolicy = {};

  if (root.required_ci_checks !== undefined) {
    const names = root.required_ci_checks;
    if (!Array.isArray(names) || names.length === 0 || names.length > MAX_CHECKS) throw new PolicyError(`required_ci_checks must list 1 to ${MAX_CHECKS} check names`);
    if (!names.every((n): n is string => typeof n === "string" && n.trim() === n && n.length > 0 && n.length <= 100)) {
      throw new PolicyError("required_ci_checks must contain plain check names of up to 100 characters");
    }
    policy.requiredCiChecks = [...new Set(names)];
  }
  if (root.author !== undefined) {
    const author = root.author;
    if (typeof author !== "string" || (author !== "human" && !Object.hasOwn(FAMILIES, author))) {
      throw new PolicyError(`author must be human or one of ${Object.keys(FAMILIES).join(", ")}`);
    }
    policy.author = author as ModelFamily | "human";
  }
  if (root.model_reviews !== undefined) {
    const min = fields(root.model_reviews, "model_reviews", ["min_distinct_families"]).min_distinct_families;
    if (typeof min !== "number" || !Number.isInteger(min) || min < 2 || min > 5) throw new PolicyError("model_reviews.min_distinct_families must be a whole number from 2 to 5");
    policy.minModelFamilies = min;
  }
  if (root.scans !== undefined) {
    const scans = fields(root.scans, "scans", ["risky_patterns", "weak_crypto", "quantum_crypto"]);
    if (scans.risky_patterns !== undefined) {
      if (scans.risky_patterns !== "warn" && scans.risky_patterns !== "block") throw new PolicyError("scans.risky_patterns must be warn or block");
      policy.riskyPatterns = scans.risky_patterns;
    }
    if (scans.weak_crypto !== undefined) {
      if (scans.weak_crypto !== "warn" && scans.weak_crypto !== "block") throw new PolicyError("scans.weak_crypto must be warn or block");
      policy.weakCrypto = scans.weak_crypto;
    }
    if (scans.quantum_crypto !== undefined) {
      if (scans.quantum_crypto !== "warn" && scans.quantum_crypto !== "block") throw new PolicyError("scans.quantum_crypto must be warn or block");
      policy.quantumCrypto = scans.quantum_crypto;
    }
  }
  if (root.human_signoff !== undefined) {
    if (typeof root.human_signoff !== "boolean") throw new PolicyError("human_signoff must be true or false");
    policy.humanSignoff = root.human_signoff;
  }
  return policy;
}

/** Never throws. `null` means the base branch has no policy file. */
export function parseRepoPolicy(text: string | null): RepoPolicyFile {
  if (text === null) return { kind: "none" };
  try {
    return { kind: "ok", policy: read(text) };
  } catch (e) {
    if (e instanceof PolicyError) return { kind: "invalid", error: e.message };
    throw e;
  }
}
