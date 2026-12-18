import { Suspense } from "react";
import { connection } from "next/server";
import { readDashboard } from "../lib/dashboard/read";
import { DashboardView } from "./dashboard";

async function Workspace() {
  await connection();
  return <DashboardView data={await readDashboard()} />;
}

export default function Home() {
  return (
    <Suspense
      fallback={
        <main className="loading" role="status">
          Loading review evidence…
        </main>
      }
    >
      <Workspace />
    </Suspense>
  );
}
