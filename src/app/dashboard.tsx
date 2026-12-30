"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AuthBar } from "./auth-bar";
import {
  recorded as samples,
  gateStages,
  reviewSummary,
  base,
  repository,
  total,
  usd,
  type Dashboard,
  type Check,
  type Status,
  type Pull,
} from "../lib/dashboard/data";
import { Replay } from "./replay";
import styles from "./replay.module.css";
import { Brand, Icon } from "./icons";

const github = "https://github.com/" + repository;
const views = ["Pull requests", "Evidence log", "Review costs", "Replay"] as const;
type View = (typeof views)[number];
const labels = { pass: "Passed", fail: "Failed", error: "Error", running: "Running", pending: "Pending" };
const bad = (s: Status) => s === "fail" || s === "error";
const time = (date: string | null) => (date ? date.slice(0, 19).replace("T", " ") + " UTC" : "Time unavailable");
const plural = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s");

function Mark({ status }: { status: Status }) {
  return (
    <span className={"mark " + status}>
      <Icon size={14} name={status === "pass" ? "check" : bad(status) ? "cross" : "clock"} />
    </span>
  );
}

function Badge({ status }: { status: Status }) {
  return (
    <span className={"badge " + status}>
      <Mark status={status} />
      {labels[status]}
    </span>
  );
}

function Gate({ pull, requiredFamilies }: { pull: Pull; requiredFamilies?: number }) {
  const rev = pull.revisions[0];
  const active = rev.checks.filter((c) => !c.stale);
  const votes = active.filter((c) => c.kind === "model_review");
  const failed = votes.filter((c) => bad(c.status) || c.blocks > 0).length;
  const verdict = rev.decision;
  const steps = gateStages(rev, requiredFamilies);
  const secret = steps[1][1];
  const reason = rev.lastDecision
    ? `Last decision: ${labels[rev.lastDecision]} · ${time(rev.evaluated ?? null)}. Evidence has changed or is still running.`
    : secret === "fail"
      ? "The secret scan failed. Inspect the evidence before merging."
      : failed
        ? plural(failed, "model review") + " failed. See the reviewer reports below."
        : verdict === "pass"
          ? "The latest recorded gate decision passed for this revision."
          : verdict === "fail"
            ? "A required check failed. Inspect the evidence for details."
            : "Waiting for a current decision from the gate.";
  return (
    <section className={"panel gate " + verdict} aria-label="Merge readiness">
      <div className="gateIntro">
        <span className="shield">
          <Icon name={verdict === "pass" ? "check" : verdict === "fail" ? "lock" : "clock"} size={22} />
        </span>
        <div>
          <h2>
            {rev.lastDecision
              ? "Freshness unconfirmed"
              : verdict === "pass"
                ? "Gate passed"
                : verdict === "fail"
                  ? "Merge blocked"
                  : "Gate pending"}
          </h2>
          <p>{reason}</p>
        </div>
        <div className="spend">
          <small>Review cost</small>
          <strong>{usd(total(rev.checks))}</strong>
        </div>
      </div>
      <div className="steps">
        {steps.map(([label, status], i) => (
          <div className="step" key={label}>
            <Mark status={status} />
            <div>
              <strong>{label}</strong>
              <small>
                {i === 3
                  ? rev.signed === null
                    ? "Not recorded"
                    : rev.signed
                      ? "Signed"
                      : "No sign-off"
                  : labels[status]}
              </small>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

const makers = [["Nova Pro", "Amazon"], ["Qwen", "Qwen"], ["Nemotron", "NVIDIA"]];

function Reviews({ checks }: { checks: Check[] }) {
  const votes = checks.filter((c) => !c.stale && c.kind === "model_review");
  return (
    <div className="cards">
      {votes.length === 0 && <p>No model reviews recorded yet.</p>}
      {votes.map((c, i) => (
        <article className="panel model" key={i}>
          <div className="row">
            <span className={"symbol " + (c.name.startsWith("Nova Pro") ? "nova" : "qwen")}>
              <Icon size={21} name={c.name.startsWith("Nova Pro") ? "layers" : "branch"} />
            </span>
            <div>
              <h3>{c.name}</h3>
              <small>{makers.find(([name]) => c.name.startsWith(name))?.[1] ?? "Reviewer"}</small>
            </div>
            <Badge status={c.status} />
          </div>
          <p>{reviewSummary(c)}</p>
          <div className="foot">
            <span>{plural(c.blocks, "blocker")}</span>
            <code>{usd(c.micros)}</code>
          </div>
        </article>
      ))}
    </div>
  );
}

function Evidence({ pull, all = false }: { pull: Pull; all?: boolean }) {
  const [filter, setFilter] = useState("All attempts");
  const checks = (all ? pull.revisions : pull.revisions.slice(0, 1)).flatMap((r) => r.checks);
  const rows = checks
    .filter((c) => filter === "All attempts" || (filter === "Current" ? !c.stale : c.stale));
  return (
    <section>
      <div className="sectionTitle">
        <h2>Evidence log</h2>
        <select aria-label="Filter evidence" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option>All attempts</option>
          <option>Current</option>
          <option>Stale</option>
        </select>
      </div>
      <div className="panel tableWrap">
        <table>
          <thead>
            <tr>
              <th>Check</th>
              <th>Result</th>
              <th>Attempt</th>
              <th>Blockers</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c, i) => (
              <tr key={i}>
                <td>
                  <strong>{c.name}</strong>
                  {c.stale && <em>Stale</em>}
                  {all && <small>{time(c.time)}</small>}
                </td>
                <td>
                  <Badge status={c.status} />
                </td>
                <td data-label="Attempt">#{c.attempt}</td>
                <td data-label="Blockers">{c.blocks}</td>
                <td data-label="Cost">
                  <code>{c.kind === "model_review" ? usd(c.micros) : "—"}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p className="empty">
            {checks.length ? "No matching evidence." : "No evidence recorded yet. The gate stays closed until checks report."}
          </p>}
      </div>
    </section>
  );
}

function Timeline({ pull, recorded }: { pull: Pull; recorded: boolean }) {
  return (
    <section className="panel timeline">
      <h2>Revision timeline</h2>
      {recorded && (
        <article>
          <h3>GitHub activity</h3>
          <p>
            14 Dec 2026 · UTC ·{" "}
            <a className="inlineLink" href={github + "/pull/" + pull.number + "/checks"} target="_blank" rel="noreferrer">
              Check runs ↗
            </a>
          </p>
          <div className="event">
            <Icon name="pull" />
            Pull request opened <code>{pull.number === 6 ? "02:12:55" : "02:12:53"}</code>
          </div>
          <div className="event">
            <Mark status="fail" />
            Gate reported failure <code>{pull.number === 6 ? "02:13:05" : "02:13:04"}</code>
          </div>
          <div className="event">
            <Mark status="pass" />
            CI completed <code>02:13:11</code>
          </div>
        </article>
      )}
      {pull.revisions.map((r, i) => (
        <article key={i}>
          <h3>
            <Icon name="commit" /> {pull.head.slice(0, 7)} <em>{r.current ? "Current revision" : "Stale revision"}</em>
          </h3>
          <small>
            {time(r.time)} · {r.signed ? "Signed" : r.signed === null ? "Sign-off not recorded" : "No sign-off"}
          </small>
          {!r.checks.length && <p>No checks recorded for this revision yet.</p>}
          {[...r.checks]
            .sort((a, b) => (a.time ?? "").localeCompare(b.time ?? ""))
            .map((c, j) => (
              <div key={j} className="event">
                <Mark status={c.status} />
                <span>
                  {c.name} · {labels[c.status]} · #{c.attempt}
                </span>
                {c.stale && <em>Stale</em>}
                {c.time && <small>{time(c.time)}</small>}
              </div>
            ))}
        </article>
      ))}
    </section>
  );
}

function Costs({ pulls }: { pulls: Pull[] }) {
  const rows = pulls.map((p) => ({
    pr: p.number,
    checks: p.revisions.flatMap((r) => r.checks).filter((c) => c.kind === "model_review"),
  }));
  const sum = total(rows.flatMap((r) => r.checks));
  return (
    <section className="panel costs">
      <small>Recorded model costs · USD</small>
      <h2>{usd(sum)}</h2>
      <p>Includes all recorded attempts across the displayed revisions, including stale reviews.</p>
      {rows.map((r) => (
        <article key={r.pr}>
          <div className="row">
            <h3>Pull request #{r.pr}</h3>
            <code>{usd(total(r.checks))}</code>
          </div>
          <meter min={0} max={sum || 1} value={total(r.checks)} aria-label={"PR " + r.pr + " cost in microdollars"} />
          {!r.checks.length && <p>No model reviews recorded yet.</p>}
          {r.checks.map((c, i) => (
            <div key={i} className="row">
              <span>
                {c.name} · #{c.attempt} {c.stale ? "(stale)" : ""}
              </span>
              <code>{usd(c.micros)}</code>
            </div>
          ))}
        </article>
      ))}
    </section>
  );
}

export function DashboardView({ data }: { data: Dashboard }) {
  const [view, setView] = useState<View>("Pull requests");
  const [number, setNumber] = useState(6);
  const [open, setOpen] = useState(false);
  const [busy, start] = useTransition();
  const router = useRouter();
  const [showSample, setShowSample] = useState(false);
  const recorded = data.source !== "ledger" || showSample;
  const pulls = recorded ? samples : data.pulls;
  const pull = pulls.find((p) => p.number === number) ?? pulls[0];
  function navigate(v: View) {
    setView(v);
    setOpen(false);
    window.scrollTo(0, 0);
    requestAnimationFrame(() => document.querySelector("main")?.focus({ preventScroll: true }));
  }
  return (
    <div
      className="workspace"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          setOpen(false);
          document.querySelector<HTMLElement>("button.menu")?.focus();
        }
      }}
    >
      <aside className={open ? "open" : ""} id="navigation">
        <Brand />
        <a className="repo" href={github} target="_blank" rel="noreferrer">
          <Icon name="repo" size={19} />
          <span>
            <small>magiccreater</small>limpid-gate-demo
          </span>
          <Icon name="external" size={14} />
        </a>
        <nav aria-label="Workspace">
          <small>Workspace</small>
          {views.map((v, i) => (
            <button key={v} aria-current={view === v ? "page" : undefined} onClick={() => navigate(v)}>
              <Icon name={i === 0 ? "pull" : i === 1 ? "log" : i === 2 ? "chart" : "refresh"} />
              {v}
            </button>
          ))}
          <Link href="/install">
            <Icon name="lock" />
            Install on your repo
          </Link>
        </nav>
        <nav aria-label="Pull requests">
          <small>Recent pull requests</small>
          {!pulls.length && <p className="navEmpty">None recorded yet</p>}
          {pulls.map((p) => (
            <button
              key={p.number}
              aria-pressed={p === pull && view !== "Review costs" && view !== "Replay"}
              onClick={() => {
                setNumber(p.number);
                navigate("Pull requests");
              }}
            >
              <Mark status={p.revisions[0].decision} />
              {p.branch}
              <span>#{p.number}</span>
            </button>
          ))}
        </nav>
        {data.source === "ledger" && (
          <button
            className="sourceSwitch"
            onClick={() => {
              setShowSample(!showSample);
              navigate("Pull requests");
            }}
          >
            {showSample ? "Return to ledger" : "Open recorded demo"} <Icon name="arrow" size={14} />
          </button>
        )}
        <div className="source">
          <Icon name="database" />
          <div>
            {view === "Replay" ? "Local replay" : recorded ? "Recorded demo" : "Demo ledger"}
            <small>Read-only workspace</small>
          </div>
        </div>
      </aside>
      <div
        className="surface"
        onFocusCapture={(event) => {
          if (open && !event.target.closest("button.menu")) setOpen(false);
        }}
      >
        <header>
          <button
            className="menu"
            aria-label="Toggle navigation"
            aria-controls="navigation"
            aria-expanded={open}
            onClick={() => {
              setOpen(!open);
              if (!open) requestAnimationFrame(() => document.querySelector<HTMLElement>("aside.open a")?.focus());
            }}
          >
            <Icon name={open ? "cross" : "menu"} size={22} />
          </button>
          <span className="crumb">
            limpid-gate-demo <Icon name="right" size={13} />
          </span>
          {view}
          {view === "Replay" ? (
            <span className="mode">Local replay</span>
          ) : (
            <>
              <span className="mode">{recorded ? "Recorded demo" : "Ledger snapshot"}</span>
              <button
                className="refresh"
                aria-label="Refresh data"
                title="Refresh data"
                aria-busy={busy}
                onClick={() => start(() => router.refresh())}
              >
                <Icon name="refresh" />
              </button>
            </>
          )}
          <AuthBar returnTo="/" tone="light" hideWhenUnconfigured />
        </header>
        <main tabIndex={-1}>
          {view === "Replay" ? (
            <Replay exit={() => navigate("Pull requests")} />
          ) : (
            <>
              {view === "Pull requests" && (
                <button className={styles.launch} onClick={() => navigate("Replay")}>
                  <Icon name="refresh" /> Replay a blocked merge <Icon name="arrow" />
                </button>
              )}
              {data.source === "unavailable" && (
                <div role="status" className="warning">
                  <p>
                    <strong>Ledger unavailable. Showing the recorded demo.</strong> These results are from 14 Dec 2026,
                    not the current state. The database sleeps when idle, so try again in a few seconds.
                  </p>
                  <button className="github" disabled={busy} onClick={() => start(() => router.refresh())}>
                    <Icon name="refresh" size={15} />
                    {busy ? "Checking…" : "Try again"}
                  </button>
                </div>
              )}
              {!pull ? (
                <div className="panel empty">
                  <h2>No demo evidence yet</h2>
                  <p>Refresh after the first supported revision is recorded.</p>
                  <button className="link history" onClick={() => setShowSample(true)}>
                    Open recorded demo <Icon name="arrow" />
                  </button>
                </div>
              ) : view === "Review costs" ? (
                <Costs pulls={pulls} />
              ) : (
                <>
                  <div className="titleRow">
                    <div>
                      <h1>
                        Demo{": "}
                        {pull.branch} <span>#{pull.number}</span>
                      </h1>
                      <div className="meta">
                        <Icon name="branch" size={15} />
                        <code>{pull.branch}</code>
                        <Icon name="arrow" size={14} />
                        <code title={base}>main</code>
                        <a href={github + "/commit/" + pull.head} target="_blank" rel="noreferrer">
                          <Icon name="commit" size={16} />
                          {pull.head.slice(0, 7)}
                        </a>
                      </div>
                    </div>
                    <div className="titleActions">
                      <Link className="github" href={`/pr/${repository}/${pull.number}`}>
                        Sign-off status
                      </Link>
                      <a className="github" href={github + "/pull/" + pull.number} target="_blank" rel="noreferrer">
                        View on GitHub <Icon name="external" size={15} />
                      </a>
                    </div>
                  </div>
                  {view === "Pull requests" && (
                    <>
                      <Gate pull={pull} requiredFamilies={data.requiredFamilies} />
                      <div className="sectionTitle">
                        <h2>Model reviews</h2>
                        <button className="link" onClick={() => navigate("Review costs")}>
                          View costs <Icon name="right" size={13} />
                        </button>
                      </div>
                      <Reviews checks={pull.revisions[0].checks} />
                    </>
                  )}
                  {view === "Evidence log" && <Timeline pull={pull} recorded={recorded} />}
                  <Evidence key={view + pull.number} pull={pull} all={view === "Evidence log"} />
                  {view === "Pull requests" && (
                    <button className="link history" onClick={() => navigate("Evidence log")}>
                      View revision timeline <Icon name="arrow" size={15} />
                    </button>
                  )}
                </>
              )}
              <footer>
                {recorded
                  ? "Recorded preview · 14 Dec 2026 · Results may differ from GitHub today."
                  : "Latest stored results for the published demo heads. Refresh to check for updates."}
              </footer>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
