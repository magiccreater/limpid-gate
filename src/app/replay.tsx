import { useRef, useState } from "react";
import { replayFrame, stages, type Change, type Stage } from "../lib/dashboard/replay";
import { Icon } from "./icons";
import styles from "./replay.module.css";

const script = {
  recording: [
    "A hidden key stops the merge",
    "PR #5 passed CI. The scanner and both reviewers caught a key in the patch. Try a simulated fix to see what happens next.",
    "Simulate a fix",
  ],
  fixed: [
    "Two reviews pass. One person decides.",
    "The example key and reviewer instruction are gone. Both model families passed the fix. A human must approve this exact revision.",
    "Simulate sign-off",
  ],
  approved: [
    "Approved for this revision",
    "What if the code changes after approval? Choose which side of the pull request moves.",
    "Watch it go stale",
  ],
  stale: [
    "The approval no longer counts",
    "The old revision keeps its audit history. None of its checks or approvals count for the new revision.",
    "Run simulated checks",
  ],
  reviewed: [
    "New reviews, new decision",
    "Both reviewers passed the new revision. The earlier human approval still belongs to the old code.",
    "Simulate fresh sign-off",
  ],
  restored: [
    "The gate is green again",
    "Both reviewers and the human signed off on the same revision. Another change would reopen the gate.",
    "Replay again",
  ],
} as const;

export function Replay({ exit }: { exit: () => void }) {
  const [stage, setStage] = useState<Stage>("recording");
  const [confirmed, setConfirmed] = useState(false);
  const [change, setChange] = useState<Change>("head");
  const heading = useRef<HTMLHeadingElement>(null);
  const index = stages.indexOf(stage);
  const [title, description, action] = script[stage];
  const { head, base, decision, checks, signed } = replayFrame(stage, change);
  const stale = stage === "stale";
  const needsConfirmation = stage === "fixed" || stage === "reviewed";
  const real = stage === "recording";
  function go(next: Stage) {
    if (next === "recording") setChange("head");
    setConfirmed(false);
    setStage(next);
    requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
    window.scrollTo(0, 0);
  }
  return (
    <section className={styles.replay} aria-label="Gate replay">
      <div className={styles.top}>
        <button className="link" onClick={exit}>
          Exit replay
        </button>
        <span>
          Step {index + 1} of {stages.length}
        </span>
        <button className="link" disabled={real} onClick={() => go("recording")}>
          <Icon name="refresh" size={14} />
          Reset
        </button>
      </div>
      <div className={styles.track} aria-hidden="true">
        {stages.map((s, i) => (
          <span key={s} data-filled={i <= index} />
        ))}
      </div>
      <div className={styles.hero}>
        <div className={styles.origin}>
          {real ? "Recorded · PR #5 · 14 Dec 2026" : "Simulation · Illustrative results"}
        </div>
        <h1 tabIndex={-1} ref={heading}>
          {title}
        </h1>
        <p>{description}</p>
        {stage === "approved" && (
          <fieldset className={styles.options}>
            <legend>Change to simulate</legend>
            {(["head", "base"] as const).map((key) => (
              <label key={key}>
                <input type="radio" name="change" checked={change === key} onChange={() => setChange(key)} />
                {key === "head" ? "New commit" : "Base branch update"}
              </label>
            ))}
          </fieldset>
        )}
        {needsConfirmation && (
          <label className={styles.confirm} onClick={(event) => { if (event.detail > 1) event.preventDefault(); }}>
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />I
            reviewed {head} against {base}
          </label>
        )}
        <button
          disabled={needsConfirmation && !confirmed}
          className={styles.action}
          key={stage}
          onClick={() => go(stages[index + 1] ?? "recording")}
        >
          {action}
          <Icon name="arrow" />
        </button>
      </div>
      <section className={"panel " + styles.board} aria-label="Revision evidence">
        <div className={styles.summary} role="status">
          <div>
            <small>Head → Base</small>
            <code>
              {head} → {base}
            </code>
          </div>
          <strong data-state={decision}>
            <Icon name={decision === "pass" ? "check" : "lock"} />
            {decision === "pass" ? "Gate passed" : decision === "fail" ? "Merge blocked" : "Gate pending"}
          </strong>
        </div>
        {stale && (
          <p className={styles.notice}>
            Stale evidence from <code>fix-1 → main-1</code>. The {change === "head" ? "head commit" : "base branch"}{" "}
            changed. Zero checks count.
          </p>
        )}
        {checks.map((check) => (
          <div key={check.name} className={styles.row}>
            <Icon name={check.kind === "model_review" ? "layers" : "log"} />
            <div>
              <strong>{check.name}</strong>
              {check.detail && <p>{check.detail}</p>}
            </div>
            <strong data-state={check.stale ? "stale" : check.status}>
              {check.stale ? "Stale" : check.status === "pass" ? "Passed" : "Failed"}
            </strong>
          </div>
        ))}
        <div className={styles.row}>
          <Icon name="user" />
          <strong>Human sign-off</strong>
          <strong data-state={stale ? "stale" : signed ? "pass" : "pending"}>
            {real ? "Not recorded" : stale ? "Stale" : signed ? "Approved" : "Required"}
          </strong>
        </div>
      </section>
      <p className={styles.note}>Local replay · $0 spend · No GitHub writes or live model calls</p>
    </section>
  );
}
