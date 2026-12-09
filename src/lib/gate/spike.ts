/**
 * Enforcement spike (Dec 2026): decide the `limpid/gate` check from GitHub
 * events alone, with no database. It proves GitHub blocks a merge after a
 * push. It is replaced by the evidence ledger + outbox design in the plan.
 */

export interface TrustedCheck {
  appId: number;
  name: string;
}

/** Parse "15368:verify,15368:lint" into trusted (producer app, check name) pairs. */
export function parseTrustedChecks(value: string | undefined): TrustedCheck[] {
  return (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [appId, ...name] = part.split(":");
      return { appId: Number(appId), name: name.join(":") };
    })
    .filter((check) => Number.isInteger(check.appId) && check.appId > 0 && check.name.length > 0);
}

export interface CompletedCheckRun {
  name: string;
  headSha: string;
  conclusion: string | null;
  producerAppId: number | null;
}

export type SpikeVerdict =
  | { kind: "ignore"; reason: string }
  | { kind: "pass"; summary: string }
  | { kind: "fail"; summary: string };

/**
 * Judge one completed check run for a PR whose current head is `prHeadSha`.
 * Evidence counts only if it comes from a trusted producer AND is for the
 * PR's current head commit.
 */
export function judgeCheckRun(run: CompletedCheckRun, prHeadSha: string, trusted: TrustedCheck[]): SpikeVerdict {
  const isTrusted = trusted.some((t) => t.appId === run.producerAppId && t.name === run.name);
  if (!isTrusted) return { kind: "ignore", reason: `untrusted check ${run.name} from app ${run.producerAppId}` };
  if (run.headSha !== prHeadSha) {
    return {
      kind: "ignore",
      reason: `stale evidence: ${run.headSha.slice(0, 7)} is not the PR head ${prHeadSha.slice(0, 7)}`,
    };
  }
  if (run.conclusion === "success") {
    return { kind: "pass", summary: `Trusted check \`${run.name}\` passed on ${run.headSha.slice(0, 7)}.` };
  }
  return {
    kind: "fail",
    summary: `Trusted check \`${run.name}\` concluded \`${run.conclusion}\` on ${run.headSha.slice(0, 7)}.`,
  };
}
