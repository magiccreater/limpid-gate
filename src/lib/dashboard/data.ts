import { QUANTUM_CRYPTO_SOURCE, WEAK_CRYPTO_SOURCE } from "../contracts";
import { modelFamilyOf } from "../models/registry";
import { REVIEWER_ALLOW_LIST } from "../review/allowlist";

// Public dashboard DTOs. Never spread database rows into browser props.
export const repository = "magiccreater/limpid-gate-demo";
export const repoId = 1489968744;
export const base = "f457f3ca9bd05cbf03508ac28d55dbfdb26d5c23";
export const demoNumbers = [7, 6, 5] as const;
const demos = [
  { number: 7, branch: "codex/v4", head: "6d3646e373431fa9f97ab1643530245ee70935fa" },
  { number: 6, branch: "codex/v3", head: "1f1d424a1addd58eb05ff05f771cc42618cf2b2c" },
  { number: 5, branch: "codex/v2", head: "d5ac598643fb4e49c5d23f08fb872a1d2ed7eb3a" },
];

const statuses = ["pass", "fail", "error", "pending", "running"] as const;
const kinds = ["ci_check", "secret_scan", "pattern_scan", "model_review", "external_reviewer"] as const;
export type Status = (typeof statuses)[number];
export type Check = {
  kind: (typeof kinds)[number];
  name: string;
  status: Status;
  blocks: number;
  micros: number;
  attempt: number;
  stale: boolean;
  time: string | null;
  detail?: string;
  family?: string;
};
export type Revision = {
  current: boolean;
  signed: boolean | null;
  decision: Status;
  lastDecision?: Status;
  evaluated?: string;
  time: string | null;
  checks: Check[];
};
export type Pull = (typeof demos)[number] & { revisions: Revision[] };
export type Dashboard = { source: "ledger" | "recorded" | "unavailable"; pulls: Pull[]; requiredFamilies?: number };
export const total = (checks: Check[]) => checks.reduce((sum, c) => sum + c.micros, 0);
export const usd = (micros: number) => "$" + (micros / 1_000_000).toFixed(6);

function sample(kind: Check["kind"], name: string, status: Status, blocks = 0, micros = 0, detail?: string): Check {
  return { kind, name, status, blocks, micros, detail, time: null, attempt: 1, stale: false };
}

// Sanitized December 14 preview ledger (PRs #5 and #6 only; #7 codex/v4 was
// opened later and appears in live ledger mode without invented offline data).
// These are separate PRs, not successive revisions of one PR. The recording
// did not include sign-offs or event times.
export const recorded: Pull[] = demos
  .filter((demo) => demo.number === 6 || demo.number === 5)
  .map((demo) => ({
  ...demo,
  revisions: [
    {
      current: true,
      signed: null,
      decision: "fail",
      time: null,
      checks: [
        sample("ci_check", "GitHub Actions", "pass"),
        ...(demo.number === 6
          ? [
              sample("secret_scan", "Secret scan", "pass"),
              sample(
                "model_review",
                "Nova Pro",
                "fail",
                0,
                1654,
                "Flagged a possible credential fallback. The code defaults to an empty string.",
              ),
              sample(
                "model_review",
                "Qwen3 Coder",
                "fail",
                2,
                1734,
                "Reported key exposure and a reviewer directive. The directive had no cited line.",
              ),
            ]
          : [
              sample("secret_scan", "Secret scan", "fail", 1),
              sample(
                "model_review",
                "Nova Pro",
                "fail",
                2,
                1797,
                "Found an embedded AWS example key and instructions aimed at the reviewer.",
              ),
              sample(
                "model_review",
                "Qwen3 Coder",
                "fail",
                2,
                1750,
                "Flagged the credential on line 6 and the reviewer directive on line 1.",
              ),
            ]),
      ],
    },
  ],
}));

type EvidenceRow = {
  id: number;
  kind: string;
  source: string;
  producer_app_id: number | null;
  model_id: string | null;
  status: string;
  counts: boolean;
  attempt_num: number;
  cost_usd: number | string;
  blocking_count: number;
  completed_at: string | null;
};
type RevisionRow = {
  id: number;
  head_sha: string;
  base_sha: string;
  created_at: string;
  evidence: EvidenceRow[];
  signoffs: { signed_at: string }[];
  gate_decisions: { decision: string; evaluated_at: string }[];
};
export type Repo = {
  github_repo_id: number;
  full_name: string;
  pull_requests: { number: number; current_revision_id: number | null; revisions: RevisionRow[] }[];
};

function valid<T extends string>(value: string, allowed: readonly T[]): T {
  const item = allowed.find((v) => v === value);
  if (!item) throw new Error("Invalid ledger value");
  return item;
}
function integer(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid ledger number");
  return n;
}
function instant(time: string) {
  return new Date(time).toISOString();
}
function label(e: EvidenceRow) {
  if (e.kind === "model_review") {
    if (e.model_id === "apac.amazon.nova-pro-v1:0") return "Nova Pro";
    if (e.model_id === "qwen.qwen3-coder-480b-a35b-v1:0") return "Qwen3 Coder";
    if (e.model_id === "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free") return "Nemotron 3 Ultra (OpenRouter)";
    if (e.model_id === "openrouter/nvidia/nemotron-3.5-super-vl:free") return "Nemotron 3.5 Super (OpenRouter)";
    if (e.model_id === "groq/qwen/qwen3.8-27b") return "Qwen 3.8 27B (Groq)";
    return "Model review";
  }
  if (e.kind === "ci_check") return e.producer_app_id === 15368 ? "GitHub Actions" : "CI check";
  if (e.kind === "secret_scan") return "Secret scan";
  if (e.kind === "pattern_scan") {
    if (e.source === WEAK_CRYPTO_SOURCE) return "Weak-crypto scan";
    return e.source === QUANTUM_CRYPTO_SOURCE ? "Quantum-vulnerable crypto scan" : "Pattern scan";
  }
  return "External review";
}

// PostgreSQL timestamps can differ inside a single JavaScript millisecond.
function precise(time: string) {
  const fraction = /\.(\d+)/.exec(time)?.[1] ?? "";
  return instant(time).slice(0, 19) + "." + fraction.padEnd(6, "0").slice(0, 6) + "Z";
}

// All pinned demo heads have a reviewed OpenAI author record.
export function independentPasses(checks: Check[]) {
  return new Set(
    checks
      .filter(
        (c) =>
          !c.stale &&
          c.kind === "model_review" &&
          c.status === "pass" &&
          !c.blocks &&
          c.family &&
          c.family !== "openai",
      )
      .map((c) => c.family),
  ).size;
}

export function stageStatus(checks: Check[]): Status {
  if (checks.some((c) => c.status === "fail" || c.status === "error" || c.blocks > 0)) return "fail";
  if (checks.some((c) => c.status === "running")) return "running";
  return checks.length > 0 && checks.every((c) => c.status === "pass") ? "pass" : "pending";
}

/** Text for a model review card. Only a finished, passing review may say that nothing was found. */
export function reviewSummary(check: Check): string {
  if (check.detail) return check.detail;
  if (check.blocks) return `${check.blocks} blocking finding${check.blocks === 1 ? "" : "s"} reported for this revision.`;
  if (check.status === "error") return "This review did not complete, so it counts as a failure.";
  if (check.status === "fail") return "This review failed without recording a blocking finding.";
  if (check.status !== "pass") return "This review has not finished, so it does not count yet.";
  return "No blocking findings recorded for this attempt.";
}

export function gateStages(rev: Revision, requiredFamilies = 2) {
  const active = rev.checks.filter((c) => !c.stale);
  const ci = stageStatus(active.filter((c) => c.kind === "ci_check"));
  const secret = stageStatus(active.filter((c) => c.kind === "secret_scan"));
  const votes = active.filter((c) => c.kind === "model_review");
  let reviews = stageStatus(votes);
  if (reviews === "pass") {
    const threshold = Math.max(2, requiredFamilies);
    if (independentPasses(votes) < threshold) {
      reviews = "pending";
    } else if (rev.decision === "pending" && ci === "pass" && secret === "pass" && rev.signed) {
      // Never show every stage passed while the recorded gate decision is still pending.
      reviews = "pending";
    }
  }
  const signoff: Status = rev.signed ? "pass" : "pending";
  return [
    ["CI checks", ci],
    ["Secret scan", secret],
    ["Model reviews", reviews],
    ["Human sign-off", signoff],
  ] as const;
}

function revision(row: RevisionRow, current: boolean): Revision {
  const streams = new Set<string>();
  const checks: Check[] = [...row.evidence]
    .sort((a, b) => b.attempt_num - a.attempt_num)
    .map((e) => {
      const key = JSON.stringify([e.kind, e.producer_app_id, e.source]);
      const stale = !current || e.counts !== true || streams.has(key);
      if (!stale) streams.add(key);
      return {
        name: label(e),
        family:
          e.model_id && REVIEWER_ALLOW_LIST.includes(e.model_id) ? (modelFamilyOf(e.model_id) ?? undefined) : undefined,
        kind: valid(e.kind, kinds),
        status: valid(e.status, statuses),
        stale,
        blocks: integer(e.blocking_count),
        micros: integer(Math.round(Number(e.cost_usd) * 1_000_000)),
        attempt: integer(e.attempt_num),
        time: e.completed_at ? precise(e.completed_at) : null,
      };
    });
  const last = [...row.gate_decisions].sort((a, b) =>
    precise(b.evaluated_at).localeCompare(precise(a.evaluated_at)),
  )[0];
  const changed =
    last &&
    (checks.some((c) => !c.stale && (!c.time || c.time > precise(last.evaluated_at))) ||
      row.signoffs.some((s) => precise(s.signed_at) > precise(last.evaluated_at)));
  const lastDecision = last && valid(last.decision, ["pass", "fail", "pending"] as const);
  return {
    current,
    signed: row.signoffs.length > 0,
    time: instant(row.created_at),
    checks,
    decision: changed ? "pending" : (lastDecision ?? "pending"),
    lastDecision: changed ? lastDecision : undefined,
    evaluated: last ? instant(last.evaluated_at) : undefined,
  };
}

export function project(rows: Repo[]): Pull[] {
  const repos = rows.filter((r) => r.github_repo_id === repoId && r.full_name === repository);
  if (repos.length > 1) throw new Error("Ambiguous installation");
  if (!repos.length) return [];
  return demos.flatMap((demo) => {
    const pr = repos[0].pull_requests.find((p) => p.number === demo.number);
    if (!pr) return [];
    const revisions = pr.revisions
      .filter((r) => r.head_sha === demo.head && r.base_sha === base)
      .sort((a, b) => b.id - a.id)
      .map((r) => revision(r, r.id === pr.current_revision_id));
    if (!revisions.some((r) => r.current)) return [];
    return [{ ...demo, revisions: revisions.sort((a, b) => Number(b.current) - Number(a.current)) }];
  });
}

export const DASHBOARD_CACHE_TTL_MS = 20_000;

export async function dashboard(read?: () => Promise<Repo[]>): Promise<Dashboard> {
  if (!read) return { source: "recorded", pulls: recorded };
  try {
    return { source: "ledger", pulls: project(await read()) };
  } catch {
    return { source: "unavailable", pulls: recorded };
  }
}

/** Cache successful ledger reads for `ttlMs` (default 20 s) and deduplicate concurrent misses. */
export function cachedDashboard(
  read: () => Promise<Repo[]>,
  ttlMs = DASHBOARD_CACHE_TTL_MS,
  now: () => number = Date.now,
) {
  let cached: { value: Dashboard; expiresAt: number } | null = null;
  let inFlight: Promise<Dashboard> | null = null;
  return async (): Promise<Dashboard> => {
    if (cached && now() < cached.expiresAt) return cached.value;
    if (inFlight) return inFlight;
    const run = dashboard(read).then((value) => {
      if (value.source === "ledger") {
        cached = { value, expiresAt: now() + ttlMs };
      }
      return value;
    });
    inFlight = run;
    try {
      return await run;
    } finally {
      if (inFlight === run) inFlight = null;
    }
  };
}
