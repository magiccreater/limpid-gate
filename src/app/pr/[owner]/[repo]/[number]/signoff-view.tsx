"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AuthBar, startGitHubSignIn } from "../../../../auth-bar";
import { Brand, Icon } from "../../../../icons";
import styles from "../../../../screens.module.css";
import { blockedBy, type GateStep, type StepStatus } from "../../../../../lib/gate/steps";
import {
  loadSignoff,
  SignoffLoadGuard,
  submitSignoff,
  type SignoffLoadResult,
  type SignoffState,
  type SignoffView,
} from "../../../../../lib/dashboard/signoff-client";

interface SignoffClientProps {
  owner: string;
  repo: string;
  number: string;
}

type ScreenState =
  | { kind: "loading" }
  | SignoffLoadResult;

interface Banner {
  tone: "warn" | "error" | "info";
  text: string;
}

const STATE_COPY: Record<SignoffState, { badge: string; tone: "pass" | "ready" | "warn" | "fail"; title: string; subtitle: string }> = {
  ready: {
    badge: "Ready to sign off",
    tone: "ready",
    title: "Ready for human sign-off",
    subtitle: "Everything else this repository requires has passed for this exact revision. Sign off to turn the gate green.",
  },
  signed: {
    badge: "Signed off",
    tone: "pass",
    title: "Signed off on this revision",
    subtitle: "A repository writer has signed off on this exact revision. Any new push or policy change will require fresh evidence and sign-off.",
  },
  waiting: {
    badge: "Not ready",
    tone: "warn",
    title: "Not ready for sign-off",
    subtitle: "Human sign-off opens only when all other required checks pass and the pull request is eligible.",
  },
  updating: {
    badge: "Updating",
    tone: "warn",
    title: "Could not catch up with GitHub yet",
    subtitle: "The latest re-check failed or is waiting to retry. Wait a moment and refresh.",
  },
  not_required: {
    badge: "Not required",
    tone: "pass",
    title: "Human sign-off not required",
    subtitle: "This repository's policy does not require a human sign-off for this pull request.",
  },
  closed: {
    badge: "Closed",
    tone: "fail",
    title: "Pull request is closed",
    subtitle: "Closed pull requests cannot be signed off.",
  },
};

const STEP_COPY: Record<StepStatus, { label: string; tone: "pass" | "ready" | "warn" | "fail" | "idle"; icon: "check" | "cross" | "clock" | "user" }> = {
  passed: { label: "Passed", tone: "pass", icon: "check" },
  failed: { label: "Failed", tone: "fail", icon: "cross" },
  running: { label: "Running", tone: "idle", icon: "clock" },
  action: { label: "Needs you", tone: "warn", icon: "user" },
  waiting: { label: "Waiting", tone: "idle", icon: "clock" },
};

/** While checks run, look again this often, and give up after about 5 minutes. */
const POLL_MS = 10_000;
const MAX_POLLS = 30;

export function Steps({ steps }: { steps: readonly GateStep[] }) {
  return (
    <ol className={styles.steps} aria-label="Checks">
      {steps.map((step, i) => {
        const copy = STEP_COPY[step.status];
        return (
          <li key={`${step.kind}-${step.name}-${i}`} className={styles.step}>
            <span className={styles.stateBadge} data-tone={copy.tone}>
              <Icon name={copy.icon} size={13} />
              {copy.label}
            </span>
            <div>
              <strong>{step.name}</strong>
              <p className={styles.muted}>{step.note}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function formatUtc(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return `${parsed.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export function SignoffScreen({ owner, repo, number }: SignoffClientProps) {
  const returnTo = `/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(number)}`;
  const prUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${encodeURIComponent(number)}`;

  const [screen, setScreen] = useState<ScreenState>({ kind: "loading" });
  const [banner, setBanner] = useState<Banner | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [pollingStopped, setPollingStopped] = useState(false);
  const loadGuardRef = useRef<SignoffLoadGuard | null>(null);
  const getGuard = useCallback(() => {
    if (!loadGuardRef.current) loadGuardRef.current = new SignoffLoadGuard();
    return loadGuardRef.current;
  }, []);

  const fetchStatus = useCallback(async (clearBanner = true) => {
    const token = getGuard().start();
    setScreen({ kind: "loading" });
    setPollingStopped(false);
    if (clearBanner) setBanner(null);
    const result = await loadSignoff(owner, repo, number, fetch, token.signal);
    if (token.isCurrent()) setScreen(result);
  }, [getGuard, owner, repo, number]);

  useEffect(() => {
    const guard = getGuard();
    const token = guard.start();
    loadSignoff(owner, repo, number, fetch, token.signal).then((result) => {
      if (token.isCurrent()) setScreen(result);
    });
    return () => {
      guard.cancel();
    };
  }, [getGuard, owner, repo, number]);

  // Checks finish on GitHub, not here: look again while they run, and when the person comes back to this tab.
  const waiting = screen.kind === "ok" && (screen.view.state === "waiting" || screen.view.state === "updating");
  const running = screen.kind === "ok" && screen.view.state === "waiting" && !!screen.view.steps?.some((s) => s.status === "running");
  useEffect(() => {
    if (!waiting) return;
    const guard = getGuard();
    let polls = 0;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      const token = guard.start();
      const result = await loadSignoff(owner, repo, number, fetch, token.signal);
      // A failed look keeps what is on screen; the person can still choose Refresh status.
      if (token.isCurrent() && result.kind !== "unavailable") setScreen(result);
    };
    const onReturn = () => void look();
    // The next wait starts after the last answer, so a slow answer is never cut off by the next look.
    const wait = () => {
      timer = setTimeout(async () => {
        await look();
        if (left) return;
        if (++polls < MAX_POLLS) wait();
        else setPollingStopped(true);
      }, POLL_MS);
    };
    if (running) wait();
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      left = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [waiting, running, getGuard, owner, repo, number]);

  async function handleGitHubSignIn() {
    setSigningIn(true);
    setBanner(null);
    const err = await startGitHubSignIn(returnTo);
    if (err) {
      setBanner({ tone: "error", text: err });
      setSigningIn(false);
    }
  }

  async function handleSignOff(view: SignoffView) {
    if (submitting || view.revisionId === null || view.state !== "ready") return;
    const guard = getGuard();
    // Abort any in-flight GET so it cannot overwrite the sign-off result, without aborting the POST itself.
    const postGeneration = guard.cancel();
    setSubmitting(true);
    setBanner(null);

    // Single POST for the exact revisionId the person saw; never auto-retried.
    const result = await submitSignoff(owner, repo, number, view.revisionId);
    setSubmitting(false);
    if (!guard.isGeneration(postGeneration)) return;

    switch (result.kind) {
      case "signed":
        setScreen({ kind: "ok", view: result.view });
        setBanner(
          result.published
            ? { tone: "info", text: "Sign-off recorded and published to GitHub." }
            : {
                tone: "warn",
                text: "Your sign-off is saved, but publishing the check to GitHub was delayed. The background job will update GitHub shortly.",
              },
        );
        return;
      case "changed":
        setScreen({ kind: "ok", view: result.view });
        setBanner({ tone: "warn", text: result.message });
        return;
      case "not_ready":
        setScreen({ kind: "ok", view: result.view });
        setBanner({ tone: "warn", text: result.message });
        return;
      case "signed_out":
        setScreen({ kind: "signed_out" });
        setBanner({ tone: "warn", text: "Your session ended. Sign in with GitHub to sign off." });
        return;
      case "no_github_account":
        setScreen({ kind: "no_github_account", message: result.message });
        return;
      case "not_found":
        setScreen({ kind: "not_found", message: result.message });
        return;
      case "cross_site":
      case "bad_request":
      case "unavailable":
        setBanner({ tone: "error", text: result.message });
        return;
    }
  }

  const steps = (screen.kind === "ok" && screen.view.steps) || [];
  const blocked = screen.kind === "ok" && screen.view.state === "waiting" ? blockedBy(steps) : null;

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
        <AuthBar returnTo={returnTo} onAuthChange={() => void fetchStatus(true)} />
      </header>

      <main className={styles.page}>
        <div className={styles.headingRow}>
          <div>
            <h1>
              {owner}/{repo} <span>#{number}</span>
            </h1>
            {screen.kind === "ok" && (
              <div className={styles.shaRow}>
                <span>Revision</span>
                <code title={screen.view.headSha}>{screen.view.headSha.slice(0, 7)}</code>
                <Icon name="arrow" size={14} />
                <code title={screen.view.baseSha}>{screen.view.baseSha.slice(0, 7)}</code>
                {screen.view.login && <span>· Signed in as @{screen.view.login}</span>}
              </div>
            )}
          </div>
          <a className={styles.secondaryBtn} href={prUrl} target="_blank" rel="noreferrer">
            View on GitHub
            <Icon name="external" size={14} />
          </a>
        </div>

        {banner && (
          <p
            className={`${styles.notice} ${
              banner.tone === "error" ? styles.noticeError : banner.tone === "info" ? styles.noticeInfo : ""
            }`}
            role={banner.tone === "info" ? "status" : "alert"}
          >
            {banner.text}
          </p>
        )}

        {screen.kind === "loading" && (
          <section className={styles.card} role="status" aria-live="polite">
            <p>Checking pull request status with GitHub… This may take a few seconds.</p>
            <noscript>
              <p>Sign-off needs JavaScript. Without it, open the pull request on GitHub to see its checks.</p>
            </noscript>
          </section>
        )}

        {screen.kind === "signed_out" && (
          <section className={styles.card} aria-label="Sign in required">
            <h2>Sign in with GitHub</h2>
            <p>
              Sign in with your GitHub account to check write access and sign off on{" "}
              <code>
                {owner}/{repo}#{number}
              </code>
              .
            </p>
            <div className={styles.actions}>
              <button type="button" className={styles.primaryBtn} disabled={signingIn} onClick={handleGitHubSignIn}>
                <Icon name="user" size={15} />
                {signingIn ? "Redirecting…" : "Sign in with GitHub"}
              </button>
            </div>
          </section>
        )}

        {screen.kind === "no_github_account" && (
          <section className={styles.card} aria-label="GitHub account required">
            <h2>GitHub account required</h2>
            <p>{screen.message}</p>
            <div className={styles.actions}>
              <button type="button" className={styles.primaryBtn} disabled={signingIn} onClick={handleGitHubSignIn}>
                <Icon name="user" size={15} />
                {signingIn ? "Redirecting…" : "Sign in with GitHub"}
              </button>
            </div>
          </section>
        )}

        {screen.kind === "not_found" && (
          <section className={styles.card} aria-label="Pull request unavailable">
            <h2>Pull request not available</h2>
            <p>{screen.message}</p>
            <div className={styles.actions}>
              <Link href="/install" className={styles.secondaryBtn}>
                Install Limpid Gate
              </Link>
              <button type="button" className={styles.secondaryBtn} onClick={() => void fetchStatus(true)}>
                <Icon name="refresh" size={14} />
                Check again
              </button>
            </div>
          </section>
        )}

        {screen.kind === "unavailable" && (
          <section className={styles.card} aria-label="Service unavailable">
            <h2>Could not check this pull request</h2>
            <p>{screen.message}</p>
            <div className={styles.actions}>
              <button type="button" className={styles.secondaryBtn} onClick={() => void fetchStatus(true)}>
                <Icon name="refresh" size={14} />
                Try again
              </button>
            </div>
          </section>
        )}

        {screen.kind === "ok" && (
          <>
            <section className={styles.card} aria-label="Sign-off status">
              <div className={styles.stateHeader}>
                <span className={styles.stateBadge} data-tone={STATE_COPY[screen.view.state].tone}>
                  <Icon
                    name={
                      STATE_COPY[screen.view.state].tone === "pass" || STATE_COPY[screen.view.state].tone === "ready"
                        ? "check"
                        : STATE_COPY[screen.view.state].tone === "fail"
                          ? "cross"
                          : "clock"
                    }
                    size={13}
                  />
                  {STATE_COPY[screen.view.state].badge}
                </span>
              </div>
              <h2>{blocked?.title ?? STATE_COPY[screen.view.state].title}</h2>
              <p role="status">
                {blocked?.text ?? STATE_COPY[screen.view.state].subtitle}
                {running && (pollingStopped ? " Choose Refresh status to check again." : " This page updates by itself.")}
              </p>

              {steps.length > 0 && <Steps steps={steps} />}

              {screen.view.reasons.length > 0 && (
                <details open={steps.length === 0}>
                  <summary>{steps.length === 0 ? "Reasons" : "Exact reasons from the gate"}</summary>
                  <ul className={styles.reasonList}>
                    {screen.view.reasons.map((reason, i) => (
                      <li key={i}>{reason}</li>
                    ))}
                  </ul>
                </details>
              )}

              <div className={styles.actions}>
                {screen.view.state === "ready" && screen.view.revisionId !== null && (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={submitting}
                    onClick={() => void handleSignOff(screen.view)}
                  >
                    <Icon name="check" size={15} />
                    {submitting ? "Signing off…" : "Sign off on this revision"}
                  </button>
                )}
                {blocked && (
                  <a className={styles.secondaryBtn} href={`${prUrl}/checks`} target="_blank" rel="noreferrer">
                    Open checks on GitHub
                    <Icon name="external" size={14} />
                  </a>
                )}
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={submitting}
                  onClick={() => void fetchStatus(true)}
                >
                  <Icon name="refresh" size={14} />
                  Refresh status
                </button>
              </div>
            </section>

            <section className={styles.card} aria-label="Recorded sign-offs">
              <h2>Sign-offs for this revision</h2>
              {screen.view.signoffs.length === 0 ? (
                <p className={styles.muted}>No human sign-offs recorded for this revision yet.</p>
              ) : (
                <ul className={styles.signoffList}>
                  {screen.view.signoffs.map((s, i) => (
                    <li key={`${s.githubLogin ?? "user"}-${s.signedAt}-${i}`} className={styles.signoffItem}>
                      <strong>{s.githubLogin ? `@${s.githubLogin}` : "Repository writer"}</strong>
                      <span className={styles.muted}>{formatUtc(s.signedAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
