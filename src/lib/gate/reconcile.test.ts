import { describe, expect, it } from "vitest";
import { GATE_CHECK_NAME, reconcileGate, type GateGitHub, type PullSnapshot } from "./reconcile";
import { parseTrustedChecks, type ObservedCheckRun, type SpikeVerdict } from "./spike";

const OUR_APP = 777;
const CI = 15368;
const trusted = parseTrustedChecks(`${CI}:verify`);
const A = "a".repeat(40);
const BASE = "b".repeat(40);
const B = "b".repeat(40);

/** An in-memory GitHub: one PR, check runs per commit, ids always increasing. */
class FakeGitHub implements GateGitHub {
  nextId = 1;
  runs: ObservedCheckRun[] = [];
  pull: PullSnapshot = { number: 1, state: "open", headSha: A, isFork: false, baseSha: BASE, baseRepoId: 99 };
  /** Runs before each publish lands, to simulate something changing mid-flight. */
  beforePublish: (() => void) | null = null;
  /** Simulates GitHub reporting more runs than the client could read. */
  truncated = false;
  /** How GitHub stores the text we send. */
  storeText = (s: string) => s;

  addCi(sha: string, conclusion: string | null, status = "completed") {
    this.runs.push({ id: this.nextId++, name: "verify", headSha: sha, status, conclusion, producerAppId: CI });
  }
  gate(sha: string): ObservedCheckRun | undefined {
    return this.runs
      .filter((r) => r.headSha === sha && r.name === GATE_CHECK_NAME && r.producerAppId === OUR_APP)
      .sort((a, b) => b.id - a.id)[0];
  }
  async getPull() {
    return { ...this.pull };
  }
  async listCheckRuns(sha: string) {
    const runs = this.runs.filter((r) => r.headSha === sha).map((r) => ({ ...r }));
    return { runs, complete: !this.truncated, totalCount: this.truncated ? 1000 + runs.length : runs.length };
  }
  async publish(sha: string, verdict: SpikeVerdict) {
    this.beforePublish?.();
    this.beforePublish = null;
    this.runs.push({
      id: this.nextId++,
      name: GATE_CHECK_NAME,
      headSha: sha,
      status: verdict.kind === "pending" ? "in_progress" : "completed",
      conclusion: verdict.kind === "pending" ? null : verdict.kind === "pass" ? "success" : "failure",
      producerAppId: OUR_APP,
      summary: this.storeText(verdict.summary),
    });
  }
}

describe("reconcileGate", () => {
  it("T-007 AC-014: new reasons for the same verdict replace the old text, once", async () => {
    const gh = new FakeGitHub();
    let summary = "Review errored.\nCI check `verify` is pending.";
    const decide = async (): Promise<SpikeVerdict> => ({ kind: "fail", summary });
    await reconcileGate(gh, 1, decide, OUR_APP);
    summary = "Review errored.";
    expect(await reconcileGate(gh, 1, decide, OUR_APP)).toMatchObject({ published: 1, converged: true });
    expect(gh.gate(A)).toMatchObject({ conclusion: "failure", summary });
    expect(await reconcileGate(gh, 1, decide, OUR_APP)).toMatchObject({ published: 0, converged: true });
  });

  it("T-007 AC-014: a commit with too many check runs doesn't get another one on every call", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    gh.truncated = true; // the fake's total grows with each publish, as GitHub's does
    expect(await reconcileGate(gh, 1, trusted, OUR_APP)).toMatchObject({ verdict: "pending", published: 1 });
    expect(await reconcileGate(gh, 1, trusted, OUR_APP)).toMatchObject({ verdict: "pending", published: 0, converged: true });
  });

  it("T-007 AC-014: text that GitHub stores differently doesn't keep a job from converging", async () => {
    const gh = new FakeGitHub();
    const decide = async (): Promise<SpikeVerdict> => ({ kind: "fail", summary: "One.\nTwo." });
    gh.storeText = (s) => `${s.replace(/\n/g, "\r\n")}\n`;
    await reconcileGate(gh, 1, decide, OUR_APP);
    expect(await reconcileGate(gh, 1, decide, OUR_APP)).toMatchObject({ published: 0, converged: true });
    gh.storeText = () => "cut";
    gh.runs = [];
    expect(await reconcileGate(gh, 1, decide, OUR_APP)).toMatchObject({ published: 1, converged: true });
    expect(await reconcileGate(gh, 1, decide, OUR_APP)).toMatchObject({ published: 1, converged: true });
  });

  it("a delayed 'PR updated' event after CI passed does not flip the gate back to pending (Codex, PR #4)", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    await reconcileGate(gh, 1, trusted, OUR_APP); // CI webhook handled: green
    expect(gh.gate(A)?.conclusion).toBe("success");

    const late = await reconcileGate(gh, 1, trusted, OUR_APP); // the delayed pull_request webhook
    expect(late.published).toBe(0);
    expect(gh.gate(A)?.conclusion).toBe("success");
  });

  it("a newer failing re-run on the same commit beats the older success", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    await reconcileGate(gh, 1, trusted, OUR_APP);
    gh.addCi(A, "failure");
    await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(gh.gate(A)?.conclusion).toBe("failure");
  });

  it("a handler that publishes a stale green during a race corrects itself", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    // While this handler is about to publish "pass", a failing re-run lands.
    gh.beforePublish = () => gh.addCi(A, "failure");
    const result = await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(result.published).toBe(2);
    expect(gh.gate(A)?.conclusion).toBe("failure");
    expect(result.converged).toBe(true);
  });

  it("a push during publishing moves the gate to the new head, pending", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    gh.beforePublish = () => {
      gh.pull.headSha = B;
    };
    const result = await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(result.headSha).toBe(B);
    expect(gh.gate(B)?.status).toBe("in_progress");
  });

  it("evidence for the old head never makes the new head green", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    gh.pull.headSha = B;
    await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(gh.gate(B)?.status).toBe("in_progress");
    expect(gh.gate(A)).toBeUndefined();
  });

  it("fork PRs stay pending (fail-closed)", async () => {
    const gh = new FakeGitHub();
    gh.pull.isFork = true;
    gh.addCi(A, "success");
    await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(gh.gate(A)?.status).toBe("in_progress");
  });

  it("does nothing for a closed PR", async () => {
    const gh = new FakeGitHub();
    gh.pull.state = "closed";
    const result = await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(result.verdict).toBe("skipped");
    expect(gh.runs).toHaveLength(0);
  });

  it("our own gate check never counts as evidence", async () => {
    const gh = new FakeGitHub();
    const selfTrusting = parseTrustedChecks(`${OUR_APP}:${GATE_CHECK_NAME}`);
    gh.runs.push({ id: gh.nextId++, name: GATE_CHECK_NAME, headSha: A, status: "completed", conclusion: "success", producerAppId: OUR_APP });
    await reconcileGate(gh, 1, selfTrusting, OUR_APP);
    expect(gh.gate(A)?.status).toBe("in_progress");
  });

  it("an incomplete check-run list keeps the gate pending, even with a passing CI run in view (Gemini, PR #4)", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(gh.gate(A)?.conclusion).toBe("success");

    // A newer failing run exists on a page the client could not read.
    gh.truncated = true;
    const result = await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(result.verdict).toBe("pending");
    expect(gh.gate(A)?.status).toBe("in_progress");
  });

  it("'rerequested' before the new run appears keeps the old verdict; the new run's 'created' flips to pending", async () => {
    const gh = new FakeGitHub();
    gh.addCi(A, "success");
    await reconcileGate(gh, 1, trusted, OUR_APP);

    // check_run.rerequested: GitHub still lists only the completed run.
    const onRerequest = await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(onRerequest.published).toBe(0);
    expect(gh.gate(A)?.conclusion).toBe("success");

    // check_run.created for the re-run: now the newest trusted run is in progress.
    gh.addCi(A, null, "in_progress");
    const onCreated = await reconcileGate(gh, 1, trusted, OUR_APP);
    expect(onCreated.verdict).toBe("pending");
    expect(gh.gate(A)?.status).toBe("in_progress");
  });
});
