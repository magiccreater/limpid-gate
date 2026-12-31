"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { AuthBar, startGitHubSignIn } from "../../../auth-bar";
import { Brand, Icon } from "../../../icons";
import styles from "../../../screens.module.css";
import {
  deleteKey,
  loadKeys,
  saveKey,
  type KeysChangeResult,
  type KeyService,
  type KeysLoadResult,
  type KeysView,
} from "../../../../lib/dashboard/keys-client";
import { SignoffLoadGuard } from "../../../../lib/dashboard/signoff-client";

export type ScreenState = { kind: "loading" } | KeysLoadResult;

export interface ServiceNote {
  service: KeyService;
  tone: "info" | "error";
  text: string;
  /** The reply was lost, so offer to look at what is saved now. */
  retry?: boolean;
}

interface Busy {
  service: KeyService;
  action: "save" | "delete";
}

const KEY_PAGES: Record<KeyService, { url: string; label: string }> = {
  OpenRouter: { url: "https://openrouter.ai/settings/keys", label: "openrouter.ai/settings/keys" },
  Groq: { url: "https://console.groq.com/keys", label: "console.groq.com/keys" },
};

function savedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return ` on ${date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })} (UTC)`;
}

/** What to say beside a service after a save or delete that left the person on this page. */
export function changeNote(service: KeyService, action: Busy["action"], hadKey: boolean, kind: KeysChangeResult["kind"]): ServiceNote {
  const error = (text: string, retry = false): ServiceNote => ({ service, tone: "error", text, retry });
  switch (kind) {
    case "ok":
      if (action === "delete") return { service, tone: "info", text: `${service} key deleted.` };
      return { service, tone: "info", text: hadKey ? `${service} key replaced.` : `${service} key saved.` };
    case "invalid_key":
      return error("That doesn't look like a key, so it wasn't saved. A key is 20 to 300 letters, digits and symbols, with no spaces. Paste it again.");
    case "not_configured":
      return error(`This Limpid Gate server isn't set up to store keys. Nothing was ${action === "save" ? "saved" : "deleted"}.`);
    case "cross_site":
      return error("This request was blocked for safety. Reload this page and try again.");
    default:
      return error(
        action === "save"
          ? "No answer, so the key may or may not be saved. Check what is saved, then paste the key again if you need to."
          : "No answer, so the key may or may not be deleted. Check what is saved, then try again.",
        true,
      );
  }
}

interface ServiceCardProps {
  entry: KeysView["services"][number];
  canSave: boolean;
  /** Nothing uses this key, so it can only be deleted. */
  unused: boolean;
  busy: Busy | null;
  note: ServiceNote | null;
  confirming: boolean;
  onSave: (service: KeyService, field: HTMLInputElement) => void;
  onAskDelete: (service: KeyService | null) => void;
  onDelete: (service: KeyService) => void;
  onRetry: () => void;
}

function ServiceCard({ entry, canSave, unused, busy, note, confirming, onSave, onAskDelete, onDelete, onRetry }: ServiceCardProps) {
  const { service, savedAt, usable } = entry;
  // Without a master key nothing opens, and that isn't this key's fault, so don't ask for it again.
  const broken = savedAt !== null && !usable && canSave && !unused;
  const id = `key-${service.toLowerCase()}`;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  const saving = busy?.service === service && busy.action === "save";
  const deleting = busy?.service === service && busy.action === "delete";

  // The button that had focus disappears when the question opens or closes, so move focus with it.
  useEffect(() => {
    if (confirming) keepRef.current?.focus();
    else if (wasConfirming.current) (deleteRef.current ?? headingRef.current)?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = event.currentTarget.querySelector("input");
    if (field && !busy) onSave(service, field);
  }

  return (
    <section className={styles.card} aria-labelledby={`${id}-title`}>
      <div className={styles.headingRow}>
        <h2 id={`${id}-title`} ref={headingRef} tabIndex={-1}>
          {service}
        </h2>
        <span className={styles.stateBadge} data-tone={savedAt && !broken ? "pass" : "warn"}>
          <Icon name={savedAt && !broken ? "check" : "clock"} size={13} />
          {broken ? "Save again" : savedAt ? "Key saved" : unused ? "No key" : "Key missing"}
        </span>
      </div>
      <p>
        {broken
          ? `The key saved${savedDate(savedAt)} can't be opened any more, so it isn't used. Save it again, or delete it. `
          : savedAt
            ? `A key was saved${savedDate(savedAt)}. It can't be shown again. `
            : "No key is saved for this repository. "}
        {savedAt && !entry.needed && "The AI reviewers on this server don't use this key."}
        {!unused && (
          <>
            Create a key at{" "}
            <a className={styles.textLink} href={KEY_PAGES[service].url} target="_blank" rel="noreferrer">
              {KEY_PAGES[service].label}
            </a>
            .
          </>
        )}
      </p>

      {canSave && (
        // The input has no name, so its value can't end up in a URL if the browser ever submits the form itself.
        <form className={styles.keyForm} onSubmit={submit}>
          <label htmlFor={id}>{savedAt ? `New ${service} key` : `${service} key`}</label>
          <input
            id={id}
            className={styles.keyInput}
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            readOnly={busy !== null}
            aria-describedby={`${id}-status`}
          />
          <div className={styles.actions}>
            {/* aria-disabled keeps keyboard focus on the button while it works. */}
            <button type="submit" className={styles.primaryBtn} aria-disabled={busy !== null}>
              <Icon name="lock" size={15} />
              {saving ? "Saving…" : broken ? "Save again" : savedAt ? "Replace key" : "Save key"}
            </button>
          </div>
        </form>
      )}

      {savedAt && !confirming && (
        <div className={styles.actions}>
          <button
            type="button"
            ref={deleteRef}
            className={styles.secondaryBtn}
            aria-disabled={busy !== null}
            onClick={() => !busy && onAskDelete(service)}
          >
            Delete {service} key
          </button>
        </div>
      )}

      {savedAt && confirming && (
        <div className={styles.confirm} role="group" aria-labelledby={`${id}-confirm`}>
          <p id={`${id}-confirm`}>
            Delete the saved {service} key?{unused ? "" : " Changes that still need a review stay blocked until you add a new one."}
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.dangerBtn}
              aria-disabled={busy !== null}
              aria-describedby={`${id}-confirm`}
              onClick={() => !busy && onDelete(service)}
            >
              {deleting ? "Deleting…" : "Yes, delete it"}
            </button>
            <button
              type="button"
              ref={keepRef}
              className={styles.secondaryBtn}
              aria-disabled={busy !== null}
              aria-describedby={`${id}-confirm`}
              onClick={() => !busy && onAskDelete(null)}
            >
              Keep the key
            </button>
          </div>
        </div>
      )}

      {/* Always in the page, so screen readers announce each new message. */}
      <div id={`${id}-status`} role="status">
        {(saving || deleting) && <p className={styles.muted}>{saving ? `Saving the ${service} key…` : `Deleting the ${service} key…`}</p>}
        {!saving && !deleting && note && (
          <p className={`${styles.notice} ${note.tone === "error" ? styles.noticeError : styles.noticeInfo}`}>{note.text}</p>
        )}
      </div>
      {!busy && note?.retry && (
        <div className={styles.actions}>
          <button type="button" className={styles.secondaryBtn} onClick={onRetry}>
            <Icon name="refresh" size={14} />
            Check what is saved
          </button>
        </div>
      )}
    </section>
  );
}

export interface SettingsBodyProps {
  owner: string;
  repo: string;
  screen: ScreenState;
  busy?: Busy | null;
  note?: ServiceNote | null;
  confirming?: KeyService | null;
  signingIn?: boolean;
  onSignIn: () => void;
  onRetry: () => void;
  onSave: (service: KeyService, field: HTMLInputElement) => void;
  onAskDelete: (service: KeyService | null) => void;
  onDelete: (service: KeyService) => void;
}

/** Everything under the heading, drawn from props alone so each state can be tested. */
export function SettingsBody({
  owner,
  repo,
  screen,
  busy = null,
  note = null,
  confirming = null,
  signingIn = false,
  onSignIn,
  onRetry,
  onSave,
  onAskDelete,
  onDelete,
}: SettingsBodyProps) {
  const retry = (label: string) => (
    <button type="button" className={styles.secondaryBtn} onClick={onRetry}>
      <Icon name="refresh" size={14} />
      {label}
    </button>
  );
  const signIn = (
    <div className={styles.actions}>
      <button type="button" className={styles.primaryBtn} disabled={signingIn} onClick={onSignIn}>
        <Icon name="user" size={15} />
        {signingIn ? "Redirecting…" : "Sign in with GitHub"}
      </button>
    </div>
  );

  switch (screen.kind) {
    case "loading":
      return (
        <section className={styles.card}>
          <p>Checking your access with GitHub… This may take a few seconds.</p>
          <noscript>
            <p>This page needs JavaScript.</p>
          </noscript>
        </section>
      );
    case "signed_out":
      return (
        <section className={styles.card}>
          <h2>Sign in with GitHub</h2>
          <p>
            Only an admin of{" "}
            <code>
              {owner}/{repo}
            </code>{" "}
            can see or change its AI keys.
          </p>
          {signIn}
        </section>
      );
    case "no_github_account":
      return (
        <section className={styles.card}>
          <h2>GitHub account required</h2>
          <p>Your account here isn&apos;t linked to GitHub. Sign in with GitHub to manage AI keys.</p>
          {signIn}
        </section>
      );
    case "not_found":
      return (
        <section className={styles.card}>
          <h2>Repository not available</h2>
          <p>No such repository, Limpid Gate isn&apos;t installed there, or your GitHub account isn&apos;t an admin of it.</p>
          <div className={styles.actions}>
            <Link href="/install" className={styles.secondaryBtn}>
              How to install
            </Link>
            {retry("Check again")}
          </div>
        </section>
      );
    case "not_configured":
      return (
        <section className={styles.card}>
          <h2>This server can&apos;t store keys yet</h2>
          <p>
            Whoever runs this Limpid Gate server needs to set it up to store keys. Until then no key can be saved or used, and the
            gate stays closed.
          </p>
          <div className={styles.actions}>{retry("Check again")}</div>
        </section>
      );
    case "unavailable":
      return (
        <section className={styles.card}>
          <h2>Could not load the AI key settings</h2>
          <p>Limpid Gate or GitHub didn&apos;t answer. Nothing was changed.</p>
          <div className={styles.actions}>{retry("Try again")}</div>
        </section>
      );
  }

  const { view } = screen;
  // Keep the card of a key that was just deleted, or its result would vanish with it.
  const services: KeysView["services"] =
    note && !view.services.some((s) => s.service === note.service)
      ? [...view.services, { service: note.service, savedAt: null, needed: false, usable: false }]
      : view.services;
  const stored = services.filter((s) => s.savedAt !== null || note?.service === s.service);
  const card = (entry: KeysView["services"][number], canSave: boolean, unused = !entry.needed) => (
    <ServiceCard
      key={entry.service}
      entry={entry}
      canSave={canSave && !unused}
      unused={unused}
      busy={busy}
      note={note?.service === entry.service ? note : null}
      confirming={confirming === entry.service}
      onSave={onSave}
      onAskDelete={onAskDelete}
      onDelete={onDelete}
      onRetry={onRetry}
    />
  );
  if (view.mode === "operator") {
    return (
      <>
        <section className={styles.card}>
          <h2>No keys needed</h2>
          <p>
            Reviews of this repository use the AI accounts of whoever runs this Limpid Gate server, so you can&apos;t save your own
            keys here.
          </p>
          {stored.some((s) => s.savedAt !== null) && <p>Keys saved earlier are still stored, but not used. You can delete them.</p>}
        </section>
        {stored.map((entry) => card(entry, false, true))}
      </>
    );
  }
  if (view.blocked === "bedrock") {
    return (
      <>
        <section className={styles.card}>
          <h2>This repository can&apos;t be reviewed here</h2>
          <p>
            This server uses an AI reviewer on Amazon Bedrock, which only its operator&apos;s own repositories may use. No key can
            change that, so the gate stays closed.
          </p>
        </section>
        {stored.map((entry) => card(entry, false, true))}
      </>
    );
  }
  if (!view.services.some((s) => s.needed)) {
    return (
      <>
        <section className={styles.card}>
          <h2>No keys to add</h2>
          <p>The AI reviewers set up on this server don&apos;t use OpenRouter or Groq, so there is no key to save here.</p>
        </section>
        {stored.map((entry) => card(entry, false))}
      </>
    );
  }

  const missing = view.services.filter((s) => s.needed && !s.usable).map((s) => s.service);
  return (
    <>
      {!view.canSave && (
        <p className={styles.notice}>
          <strong>This server can&apos;t store keys yet.</strong> Whoever runs it needs to set it up. Until then no key can be saved or
          used, and the gate stays closed.
        </p>
      )}
      {view.canSave && missing.length > 0 && (
        <p className={styles.notice}>
          <strong>The gate stays closed</strong> until you add your {missing.join(" and ")} key{missing.length > 1 ? "s" : ""}. After
          that, a review that was already waiting can take an hour or more to start.
        </p>
      )}
      {services.map((entry) => card(entry, view.canSave))}
      <section className={styles.card} aria-labelledby="keys-facts">
        <h2 id="keys-facts">Before you add a key</h2>
        <ul className={`${styles.reasonList} ${styles.bullets}`}>
          <li>
            <strong>Usage is on your own accounts.</strong> Reviews count against your OpenRouter and Groq limits. Limpid Gate only
            uses free models. Keep your Groq account on its free plan, because a paid one would be billed.
          </li>
          <li>
            <strong>Your code goes to these services.</strong> Both may keep what they are sent, and NVIDIA, which runs
            the free OpenRouter models, may train on it. So only public repositories are reviewed; a private one stays blocked.
          </li>
          <li>
            <strong>Keys are stored encrypted</strong> and never shown again, not even in part.
          </li>
          <li>
            <strong>No key, no pass.</strong> Without every key the reviewers need, the AI reviews don&apos;t run and the gate stays closed.
          </li>
          <li>A key isn&apos;t tried out when you save it. If a service refuses it, the pull request says the reviewer is unavailable.</li>
        </ul>
      </section>
    </>
  );
}

export function SettingsScreen({ owner, repo }: { owner: string; repo: string }) {
  const returnTo = `/settings/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const [screen, setScreen] = useState<ScreenState>({ kind: "loading" });
  const [banner, setBanner] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [note, setNote] = useState<ServiceNote | null>(null);
  const [confirming, setConfirming] = useState<KeyService | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const guardRef = useRef<SignoffLoadGuard | null>(null);
  const getGuard = useCallback(() => (guardRef.current ??= new SignoffLoadGuard()), []);

  const refresh = useCallback(async () => {
    const token = getGuard().start();
    setScreen({ kind: "loading" });
    setBanner(null);
    setNote(null);
    setConfirming(null);
    setBusy(null);
    const result = await loadKeys(owner, repo, fetch, token.signal);
    if (token.isCurrent()) setScreen(result);
  }, [getGuard, owner, repo]);

  useEffect(() => {
    const guard = getGuard();
    const token = guard.start();
    loadKeys(owner, repo, fetch, token.signal).then((result) => {
      if (token.isCurrent()) setScreen(result);
    });
    return () => {
      guard.cancel();
    };
  }, [getGuard, owner, repo]);

  async function signIn() {
    setSigningIn(true);
    setBanner(null);
    const error = await startGitHubSignIn(returnTo);
    if (error) {
      setBanner(error);
      setSigningIn(false);
    }
  }

  async function change(service: KeyService, action: Busy["action"], send: () => Promise<KeysChangeResult>) {
    if (busy || screen.kind !== "ok") return;
    const hadKey = screen.view.services.some((s) => s.service === service && s.savedAt !== null);
    const guard = getGuard();
    const generation = guard.cancel();
    setBusy({ service, action });
    setNote(null);
    setBanner(null);
    const result = await send();
    // Signed out, reloaded or left the page meanwhile: this reply no longer describes what is shown.
    if (!guard.isGeneration(generation)) return;
    setBusy(null);
    setConfirming(null);
    switch (result.kind) {
      case "signed_out":
        setBanner("Your session ended. Sign in again, then check what is saved.");
        setScreen(result);
        return;
      case "no_github_account":
      case "not_found":
        setScreen(result);
        return;
      case "operator":
        void refresh(); // the operator took this repository over since the page loaded
        return;
      case "ok":
        setScreen(result);
        break;
      case "not_configured":
        setScreen({ kind: "ok", view: { ...screen.view, canSave: false } });
        break;
    }
    setNote(changeNote(service, action, hadKey, result.kind));
  }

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
        <AuthBar returnTo={returnTo} onAuthChange={() => void refresh()} />
      </header>

      <main className={styles.page}>
        <div>
          <h1 ref={titleRef} tabIndex={-1}>
            AI keys
          </h1>
          <p className={styles.breakWords}>
            Keys for the AI reviews of pull requests in{" "}
            <strong>
              {owner}/{repo}
            </strong>
            .
          </p>
        </div>
        {/* Always in the page, so screen readers announce loading and its outcome. */}
        <p className={styles.srOnly} role="status">
          {SCREEN_STATUS[screen.kind]}
        </p>
        {banner && (
          <p className={`${styles.notice} ${styles.noticeError}`} role="alert">
            {banner}
          </p>
        )}
        <SettingsBody
          owner={owner}
          repo={repo}
          screen={screen}
          busy={busy}
          note={note}
          confirming={confirming}
          signingIn={signingIn}
          onSignIn={() => void signIn()}
          onRetry={() => {
            titleRef.current?.focus(); // the button pressed is about to disappear
            void refresh();
          }}
          onSave={(service, field) => void change(service, "save", () => saveKey(owner, repo, service, field))}
          onAskDelete={(service) => {
            setNote(null);
            setConfirming(service);
          }}
          onDelete={(service) => void change(service, "delete", () => deleteKey(owner, repo, service))}
        />
      </main>
    </div>
  );
}

const SCREEN_STATUS: Record<ScreenState["kind"], string> = {
  loading: "Checking your access with GitHub.",
  ok: "AI key settings loaded.",
  signed_out: "Sign in with GitHub to continue.",
  no_github_account: "A GitHub account is required.",
  not_found: "Repository not available.",
  not_configured: "This server can't store keys yet.",
  unavailable: "Could not load the AI key settings.",
};
