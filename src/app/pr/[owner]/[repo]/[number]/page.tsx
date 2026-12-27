import { Suspense } from "react";
import { SignoffScreen } from "./signoff-view";

type PageProps = {
  params: Promise<{ owner: string; repo: string; number: string }>;
};

async function SignoffParams({ params }: PageProps) {
  const { owner, repo, number } = await params;
  return <SignoffScreen owner={owner} repo={repo} number={number} />;
}

export default function PrSignoffPage({ params }: PageProps) {
  return (
    <Suspense
      fallback={
        <main className="loading" role="status">
          Loading sign-off status…
        </main>
      }
    >
      <SignoffParams params={params} />
    </Suspense>
  );
}
