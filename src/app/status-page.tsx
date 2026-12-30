import type { ReactNode } from "react";
import Link from "next/link";
import { Brand } from "./icons";
import styles from "./screens.module.css";

/** Plain full-page message for loading, error and not-found states. It never shows a gate result. */
export function StatusPage({
  title,
  role,
  children,
  actions,
}: {
  title: string;
  role?: "status" | "alert";
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <div className={styles.topbarLeft}>
          <Link href="/" className={styles.brandLink}>
            <Brand />
          </Link>
          <nav className={styles.navLinks} aria-label="Main">
            <Link href="/" className={styles.navLink}>
              Dashboard
            </Link>
            <Link href="/install" className={styles.navLink}>
              Install
            </Link>
          </nav>
        </div>
      </header>
      <main className={styles.page}>
        <section className={styles.card} role={role}>
          <h1>{title}</h1>
          {children}
          {actions && <div className={styles.actions}>{actions}</div>}
        </section>
      </main>
    </div>
  );
}
