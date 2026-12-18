import type { GatePolicy, ModelFamily } from "../contracts";
import { modelFamilyOf } from "../models/registry";
import type { PullSnapshot } from "./reconcile";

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

/** Resolve on every GitHub snapshot, including retries after a push. */
export function revisionPolicy(policy: GatePolicy, pull: PullSnapshot): GatePolicy {
  if (policy.authorFamily === undefined) return policy;
  const authorFamily = trustedAuthor(pull);
  const families = new Set(policy.reviewerModels?.map(modelFamilyOf));
  // The server requires all configured families. An author slot is ineligible,
  // so count all the others, with an absolute floor of two independent reviews.
  const excluded = authorFamily && families.has(authorFamily) ? 1 : 0;
  return { ...policy, authorFamily, minModelFamilies: Math.max(2, policy.minModelFamilies - excluded) };
}
