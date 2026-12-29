import type { GatePolicy, ModelFamily } from "../contracts";
import { modelFamilyOf } from "../models/registry";
import type { PullSnapshot } from "./reconcile";
import { GITHUB_ACTIONS_APP_ID } from "./repo-policy";

// Reviewed server records only. See docs/proofs/demo-authorship.md.
// Never populate these from PR labels, commit trailers or files on a PR branch.
const records = [
  {
    repoId: 1489968744,
    base: "f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23",
    family: "openai",
    heads: [
      "c3a0dd5be5c90e43c16baa3d8a296c90b5ddffa1",
      "d5ac598643fb4e49c5d23f08fb872a1d2ed7eb3a",
      "1f1d424a1addd58eb05ff05f771cc42618cf2b2c",
      "6d3646e373431fa9f97ab1643530245ee70935fa",
    ],
  },
] satisfies { repoId: number; base: string; family: ModelFamily; heads: string[] }[];

export function trustedAuthor(pull: PullSnapshot): ModelFamily | null {
  if (pull.isFork) return null;
  const matches = records.filter(r =>
    r.repoId === pull.baseRepoId && r.base === pull.baseSha && r.heads.includes(pull.headSha)
  );
  return matches.length === 1 ? matches[0].family : null;
}

/**
 * Who wrote this pull request's code: our reviewed record of the exact commits if there is one, otherwise what
 * the maintainers declare in `.limpid.yml` on the base branch. Null when neither says, for forks, and for an
 * invalid file. A declaration covers the whole repository; it is trusted because only people who can change the
 * protected branch can make it, not because we checked it.
 */
export function resolveAuthor(pull: PullSnapshot): ModelFamily | "human" | null {
  if (pull.isFork) return null;
  return trustedAuthor(pull) ?? (pull.repoPolicy?.kind === "ok" ? pull.repoPolicy.policy.author : undefined) ?? null;
}

const STRICTNESS = { off: 0, warn: 1, block: 2 } as const;

type CryptoSetting = GatePolicy["weakCrypto"];

/** The stricter of the server's and the file's setting for a crypto scan; absent when neither sets one. */
function stricterCrypto(server: CryptoSetting, file: "warn" | "block" | undefined): CryptoSetting {
  if (file === undefined) return server;
  return server !== undefined && STRICTNESS[server] >= STRICTNESS[file] ? server : file;
}

/** `{ [key]: value }`, or nothing when there is no value, so an unset scan stays out of the policy. */
function setting(key: "weakCrypto" | "quantumCrypto", value: CryptoSetting): Partial<GatePolicy> {
  return value === undefined ? {} : { [key]: value };
}

/** Resolve on every GitHub snapshot, including retries after a push. */
export function revisionPolicy(configured: GatePolicy, pull: PullSnapshot): GatePolicy {
  const file = pull.repoPolicy?.kind === "ok" ? pull.repoPolicy.policy : {};
  const policy: GatePolicy = {
    ...configured,
    ...(file.requiredCiChecks ? { requiredCiChecks: file.requiredCiChecks.map((name) => ({ appId: GITHUB_ACTIONS_APP_ID, name })) } : {}),
    // From here on a file can only add to what the server requires.
    patternScan: file.riskyPatterns === "block" ? "block" : configured.patternScan,
    ...setting("weakCrypto", stricterCrypto(configured.weakCrypto, file.weakCrypto)),
    ...setting("quantumCrypto", stricterCrypto(configured.quantumCrypto, file.quantumCrypto)),
    minModelFamilies: Math.max(configured.minModelFamilies, file.minModelFamilies ?? 0),
    humanSignoff: configured.humanSignoff || file.humanSignoff === true,
  };
  if (policy.authorFamily === undefined) return policy;
  const author = resolveAuthor(pull);
  if (author === "human") {
    // No model family to exclude; every configured family counts.
    const { authorFamily: _none, ...rest } = policy;
    void _none;
    return { ...rest, minModelFamilies: Math.max(2, policy.minModelFamilies) };
  }
  const families = new Set(policy.reviewerModels?.map(modelFamilyOf));
  // The server requires all configured families. An author slot is ineligible,
  // so count all the others, with an absolute floor of two independent reviews.
  const excluded = author && families.has(author) ? 1 : 0;
  return { ...policy, authorFamily: author, minModelFamilies: Math.max(2, configured.minModelFamilies - excluded, file.minModelFamilies ?? 0) };
}
