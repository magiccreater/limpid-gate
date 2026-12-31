import "server-only";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { modelFamilyOf } from "../models/registry";
import { parseReviewerIds, REVIEWER_ALLOW_LIST } from "../review/allowlist";
import {
  cachedDashboard,
  dashboard,
  DASHBOARD_CACHE_TTL_MS,
  demoNumbers,
  repoId,
  repository,
  type Dashboard,
  type Repo,
} from "./data";

function configuredRequiredFamilies(env: Record<string, string | undefined> = process.env): number {
  const families = new Set(
    parseReviewerIds(env.LIMPID_REVIEWER_MODELS)
      .map((entry) => entry.split("|")[0].trim())
      .filter((id) => REVIEWER_ALLOW_LIST.includes(id))
      .map(modelFamilyOf)
      .filter((f): f is NonNullable<typeof f> => f !== null && f !== "openai"),
  );
  return Math.max(2, families.size);
}

// The free database sleeps after 5 minutes without visitors, and the first read has to wait for it to wake.
// Until then the page shows its loading state. At 5 s that first visitor got the old recording instead.
const LEDGER_TIMEOUT_MS = 20_000;

let cachedForUrl: { url: string; read: () => Promise<Dashboard> } | null = null;

// No URL params, user-controlled filters, findings, account identities or
// free-form reasons. One joined snapshot prevents mixing two different heads,
// cached for 20 seconds so page views do not query the database every time.
export async function readDashboard(): Promise<Dashboard> {
  const url = process.env.AMPLIFY_BACKEND_URL;
  const requiredFamilies = configuredRequiredFamilies();
  if (!url) return { ...(await dashboard()), requiredFamilies };
  if (!cachedForUrl || cachedForUrl.url !== url) {
    cachedForUrl = {
      url,
      read: cachedDashboard(async () => {
        const local = ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
        const db = createClient(url, {
          awsCredentialsProvider: local
            ? async () => ({ accessKeyId: "local", secretAccessKey: "local" })
            : fromNodeProviderChain(),
        });
        const { data, error } = await db
          .from("repos")
          .select(
            `
      github_repo_id,full_name,
      pull_requests(number,current_revision_id,
        revisions(id,head_sha,base_sha,created_at,
          evidence(id,kind,source,producer_app_id,model_id,status,counts,attempt_num,cost_usd,blocking_count,completed_at),
          signoffs(signed_at),gate_decisions(decision,evaluated_at)))`,
          )
          .eq("github_repo_id", repoId)
          .eq("full_name", repository)
          .in("pull_requests.number", [...demoNumbers])
          .order("id", { referencedTable: "pull_requests.revisions", ascending: false })
          .limit(12, { referencedTable: "pull_requests.revisions" })
          .order("evaluated_at", { referencedTable: "pull_requests.revisions.gate_decisions", ascending: false })
          .limit(1, { referencedTable: "pull_requests.revisions.gate_decisions" })
          .limit(2)
          .abortSignal(AbortSignal.timeout(LEDGER_TIMEOUT_MS));
        if (error || !data) throw new Error("Ledger unavailable");
        return data as unknown as Repo[];
      }, DASHBOARD_CACHE_TTL_MS),
    };
  }
  return { ...(await cachedForUrl.read()), requiredFamilies };
}
