import Link from "next/link";
import { Brand, Icon } from "./icons";

/**
 * Prerendered into the first bytes of `/`, so it shows while the database wakes.
 * It says what the app does in plain text and shows no gate result.
 */
export function DashboardLoading() {
  return (
    <div className="workspace streamFallback">
      <aside>
        <Brand />
      </aside>
      <div className="surface">
        <header>Pull requests</header>
        <main>
          <div className="titleRow">
            <div>
              <h1>Limpid Gate</h1>
              <p>
                Limpid Gate blocks a pull request until fresh CI checks, a deterministic scan, independent model reviews
                and optional human sign-off all match the exact commit being merged.
              </p>
            </div>
          </div>
          <section className="panel empty" role="status">
            <h2 className="loadingTitle">
              <Icon name="refresh" /> Loading review evidence…
            </h2>
            <p>The database sleeps when nobody is using it. Waking it can take a few seconds.</p>
          </section>
          <footer>
            <Link className="inlineLink" href="/install">
              How to install Limpid Gate on your repo
            </Link>
          </footer>
        </main>
      </div>
    </div>
  );
}
