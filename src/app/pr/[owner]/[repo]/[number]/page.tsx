import { Suspense } from "react";
import { notFound } from "next/navigation";
import { isPullNumber } from "../../../../../lib/dashboard/signoff-client";
import { StatusPage } from "../../../../status-page";
import { SignoffScreen } from "./signoff-view";

type PageProps = {
  params: Promise<{ owner: string; repo: string; number: string }>;
};

async function SignoffParams({ params }: PageProps) {
  const { owner, repo, number } = await params;
  if (!isPullNumber(number)) notFound();
  return <SignoffScreen owner={owner} repo={repo} number={number} />;
}

export default function PrSignoffPage({ params }: PageProps) {
  return (
    <Suspense
      fallback={
        <div className="streamFallback">
          <StatusPage title="Pull request sign-off" role="status">
            <p>Loading sign-off status…</p>
            <noscript>
              <p>Sign-off needs JavaScript. If this message stays, check the address: a pull request number has only digits.</p>
            </noscript>
          </StatusPage>
        </div>
      }
    >
      <SignoffParams params={params} />
    </Suspense>
  );
}
