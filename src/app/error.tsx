"use client";

import Link from "next/link";
import { Icon } from "./icons";
import { StatusPage } from "./status-page";
import styles from "./screens.module.css";

// The thrown error is deliberately not read: its message can hold internal details.
export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
  return (
    <StatusPage
      title="This page could not load"
      role="alert"
      actions={
        <>
          <button type="button" className={styles.primaryBtn} onClick={() => retry()}>
            <Icon name="refresh" size={15} />
            Try again
          </button>
          <Link href="/install" className={styles.secondaryBtn}>
            Open the setup guide
          </Link>
        </>
      }
    >
      <p>
        Something went wrong on our side. No gate result is shown here, and this does not mean a check passed. The{" "}
        <code>limpid/gate</code> check on GitHub is not changed by this page.
      </p>
      <p>The database sleeps when nobody is using it, so trying again in a few seconds often works.</p>
    </StatusPage>
  );
}
