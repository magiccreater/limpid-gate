"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  authErrorMessage,
  browserBackend,
  RETURN_TO_STORAGE_KEY,
  safeReturnPath,
  sessionUserLabel,
  type BrowserSessionUser,
} from "../lib/dashboard/auth";
import { Icon } from "./icons";
import styles from "./screens.module.css";

interface AuthBarProps {
  /** Same-origin path to return to after GitHub sign-in completes. */
  returnTo: string;
  /** Light surface styling (e.g. inside the main dashboard header). */
  tone?: "dark" | "light";
  /** Hide the control entirely when auth env vars are unset (keeps public dashboard clean). */
  hideWhenUnconfigured?: boolean;
  /** Called after sign-out so pages can reload protected data. */
  onAuthChange?: () => void;
}

type AuthState =
  | { kind: "unconfigured" }
  | { kind: "loading" }
  | { kind: "signed_out" }
  | { kind: "signed_in"; user: BrowserSessionUser };

export async function startGitHubSignIn(returnTo: string): Promise<string | null> {
  const client = browserBackend();
  if (!client) return "Sign-in is not configured in this environment.";
  const safePath = safeReturnPath(returnTo);
  try {
    window.sessionStorage.setItem(RETURN_TO_STORAGE_KEY, safePath);
  } catch {
    // Private browsing or storage blocked: callbackURL still carries the return path.
  }
  const callbackURL = `${window.location.origin}${safePath}`;
  const { data, error } = await client.auth.signIn.social({ provider: "github", callbackURL });
  if (error || !data?.url) {
    return authErrorMessage(error);
  }
  try {
    const target = new URL(data.url);
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      return "Could not complete sign-in. Try again.";
    }
    window.location.assign(target.toString());
    return null;
  } catch {
    return "Could not complete sign-in. Try again.";
  }
}

export function AuthBar({ returnTo, tone = "dark", hideWhenUnconfigured = false, onAuthChange }: AuthBarProps) {
  const router = useRouter();
  const [state, setState] = useState<AuthState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    // Always create the browser client on mount (including on `/`) so token-mode OAuth redirects exchange their code.
    const client = browserBackend();
    if (!client) {
      queueMicrotask(() => {
        if (active) setState({ kind: "unconfigured" });
      });
      return () => {
        active = false;
      };
    }

    client.auth
      .getSession()
      .then(({ data }) => {
        if (!active) return;
        const user = data?.session?.user ?? null;
        if (user) {
          setState({ kind: "signed_in", user });
          // If an OAuth redirect returned to `/` with a saved same-origin PR path, send the person back there.
          if (window.location.pathname === "/") {
            try {
              const saved = window.sessionStorage.getItem(RETURN_TO_STORAGE_KEY);
              if (saved) {
                window.sessionStorage.removeItem(RETURN_TO_STORAGE_KEY);
                const next = safeReturnPath(saved);
                if (next !== "/") router.replace(next);
              }
            } catch {
              // Ignore storage read errors.
            }
          }
        } else {
          setState({ kind: "signed_out" });
        }
      })
      .catch(() => {
        if (active) setState({ kind: "signed_out" });
      });

    return () => {
      active = false;
    };
  }, [router]);

  const light = tone === "light";

  async function handleSignIn() {
    setBusy(true);
    setError(null);
    const err = await startGitHubSignIn(returnTo);
    if (err) {
      setError(err);
      setBusy(false);
    }
  }

  async function handleSignOut() {
    const client = browserBackend();
    if (!client) return;
    setBusy(true);
    setError(null);
    const { error: signOutError } = await client.auth.signOut();
    setBusy(false);
    if (signOutError) {
      setError(authErrorMessage(signOutError));
      return;
    }
    try {
      window.sessionStorage.removeItem(RETURN_TO_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
    setState({ kind: "signed_out" });
    onAuthChange?.();
  }

  if (state.kind === "unconfigured" && hideWhenUnconfigured) return null;

  return (
    <div className={styles.authBar}>
      {state.kind === "loading" && (
        <span className={`${styles.authStatus} ${light ? styles.authStatusLight : ""}`} role="status">
          Checking sign-in…
        </span>
      )}
      {state.kind === "unconfigured" && (
        <span className={`${styles.authStatus} ${light ? styles.authStatusLight : ""}`}>
          Sign-in unavailable
        </span>
      )}
      {state.kind === "signed_out" && (
        <button
          type="button"
          className={`${styles.authBtn} ${light ? styles.authBtnLight : ""}`}
          disabled={busy}
          onClick={handleSignIn}
        >
          <Icon name="user" size={14} />
          {busy ? "Redirecting…" : "Sign in with GitHub"}
        </button>
      )}
      {state.kind === "signed_in" && (
        <>
          <span className={`${styles.authUser} ${light ? styles.authUserLight : ""}`}>
            <Icon name="user" size={14} />
            {sessionUserLabel(state.user)}
          </span>
          <button
            type="button"
            className={`${styles.authBtn} ${light ? styles.authBtnLight : ""}`}
            disabled={busy}
            onClick={handleSignOut}
          >
            {busy ? "Signing out…" : "Sign out"}
          </button>
        </>
      )}
      {error && (
        <span className={`${styles.authError} ${light ? styles.authErrorLight : ""}`} role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
