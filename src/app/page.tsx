export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-6 px-6 py-24">
      <p className="text-sm font-medium uppercase tracking-widest text-zinc-500">
        Limpid Gate · early preview
      </p>
      <h1 className="text-4xl font-semibold leading-tight tracking-tight">
        Your coding agent opened 30 pull requests overnight. Who checked them,
        and did that check still apply after the last push?
      </h1>
      <p className="text-lg text-zinc-600 dark:text-zinc-400">
        Limpid Gate blocks AI-written pull requests until there is fresh,
        independent proof for the exact code being merged: your CI results, a
        security scan, and reviews from two different model families. Any new
        push makes the old proof stale.
      </p>
      <p className="text-sm text-zinc-500">
        Built on AWS Amplify and Amazon Bedrock for the AWS Amplify Your Ideas
        competition. Live demo coming soon.
      </p>
    </main>
  );
}
