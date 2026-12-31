import type { Metadata } from "next";
import Link from "next/link";
import { StatusPage } from "./status-page";
import styles from "./screens.module.css";

export const metadata: Metadata = { title: "Page not found · Limpid Gate" };

export default function NotFound() {
  return (
    <StatusPage
      title="Page not found"
      actions={
        <Link href="/" className={styles.primaryBtn}>
          Go to the dashboard
        </Link>
      }
    >
      <p>
        There is nothing at this address. Sign-off pages look like <code>/pr/owner/repo/12</code>, where the last part is
        the pull request number.
      </p>
    </StatusPage>
  );
}
