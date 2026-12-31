import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isRepoName } from "../../../../lib/dashboard/keys-client";
import { StatusPage } from "../../../status-page";
import { SettingsScreen } from "./settings-view";

type PageProps = {
  params: Promise<{ owner: string; repo: string }>;
};

export const metadata: Metadata = { title: "AI keys · Limpid Gate" };

async function SettingsParams({ params }: PageProps) {
  const { owner, repo } = await params;
  if (!isRepoName(owner) || !isRepoName(repo)) notFound();
  return <SettingsScreen owner={owner} repo={repo} />;
}

export default function SettingsPage({ params }: PageProps) {
  return (
    <Suspense
      fallback={
        <div className="streamFallback">
          <StatusPage title="AI keys" role="status">
            <p>Loading AI key settings…</p>
            <noscript>
              <p>This page needs JavaScript. If this message stays, check the owner and repository in the address.</p>
            </noscript>
          </StatusPage>
        </div>
      }
    >
      <SettingsParams params={params} />
    </Suspense>
  );
}
