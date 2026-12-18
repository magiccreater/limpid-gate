import "server-only";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { dashboard, repoId, repository, type Repo } from "./data";

// No URL params, user-controlled filters, findings, account identities or
// free-form reasons. One joined snapshot prevents mixing two different heads.
export function readDashboard() {
  const url = process.env.AMPLIFY_BACKEND_URL;
  if (!url) return dashboard();
  return dashboard(async () => {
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
      .in("pull_requests.number", [5, 6])
      .order("id", { referencedTable: "pull_requests.revisions", ascending: false })
      .limit(12, { referencedTable: "pull_requests.revisions" })
      .order("evaluated_at", { referencedTable: "pull_requests.revisions.gate_decisions", ascending: false })
      .limit(1, { referencedTable: "pull_requests.revisions.gate_decisions" })
      .limit(2)
      .abortSignal(AbortSignal.timeout(5000));
    if (error || !data) throw new Error("Ledger unavailable");
    return data as unknown as Repo[];
  });
}
