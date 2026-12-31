import { describe, expect, it } from "vitest";
import type { Evidence, GatePolicy } from "../contracts";
import { evaluateGate, latestAttempts } from "./evaluate";

const CI_APP = 15368;
const policy = (over: Partial<GatePolicy> = {}): GatePolicy => ({
  requiredCiChecks: [{ appId: CI_APP, name: "verify" }],
  secretScan: "off",
  patternScan: "off",
  minModelFamilies: 0,
  humanSignoff: false,
  ...over,
});
const ci = (attemptNum: number, status: Evidence["status"], over: Partial<Evidence> = {}): Evidence => ({
  kind: "ci_check",
  source: "verify",
  producerAppId: CI_APP,
  attemptNum,
  status,
  blockingCount: 0,
  modelFamily: null,
  counts: true,
  ...over,
});
const review = (family: Evidence["modelFamily"], attemptNum: number, status: Evidence["status"], blockingCount = 0): Evidence => ({
  kind: "model_review",
  source: family ?? "unknown",
  producerAppId: null,
  attemptNum,
  status,
  blockingCount,
  modelFamily: family,
  counts: true,
});
const scan = (kind: "secret_scan" | "pattern_scan", status: Evidence["status"], blockingCount = 0): Evidence => ({
  kind,
  source: "limpid-scanner",
  producerAppId: null,
  attemptNum: 1,
  status,
  blockingCount,
  modelFamily: null,
  counts: true,
});

describe("evaluateGate (T-007)", () => {
  it("test_ac_001: a revision with no evidence yet is pending, then follows only its own runs (adversarial test 2)", () => {
    // The caller passes only the current revision's evidence: after a push it starts empty.
    expect(evaluateGate({ policy: policy(), evidence: [], signedOff: false })).toMatchObject({ decision: "pending" });
    expect(evaluateGate({ policy: policy(), evidence: [ci(1, "fail")], signedOff: false }).decision).toBe("fail");
    expect(evaluateGate({ policy: policy(), evidence: [ci(1, "pass")], signedOff: false }).decision).toBe("pass");
  });

  it("test_ac_002: a failing re-run after a pass turns the gate red: the latest attempt wins (adversarial test 3)", () => {
    const result = evaluateGate({ policy: policy(), evidence: [ci(1, "pass"), ci(2, "fail")], signedOff: false });
    expect(result.decision).toBe("fail");
    expect(result.reasons[0]).toMatch(/`verify` \(app 15368\) failed \(attempt 2\)/);
  });

  it("test_ac_003: a late pass from an older attempt never turns the gate green (adversarial test 4)", () => {
    // Attempt 2 is running; attempt 1's pass arrives late. Arrival order doesn't matter, only attempt numbers.
    expect(evaluateGate({ policy: policy(), evidence: [ci(2, "running"), ci(1, "pass")], signedOff: false }).decision).toBe("pending");
    // A CI run recorded late and marked not counting is skipped even if it's the highest number seen.
    expect(evaluateGate({ policy: policy(), evidence: [ci(1, "fail"), ci(2, "pass", { counts: false })], signedOff: false }).decision).toBe("fail");
    expect(evaluateGate({ policy: policy(), evidence: [ci(1, "pass", { counts: false })], signedOff: false }).decision).toBe("pending");
  });

  it("test_ac_004: a pending attempt in flight keeps the gate pending (adversarial test 5)", () => {
    const p = policy({ requiredCiChecks: [{ appId: CI_APP, name: "verify" }, { appId: CI_APP, name: "lint" }] });
    const result = evaluateGate({ policy: p, evidence: [ci(1, "pass"), ci(1, "running", { source: "lint" })], signedOff: false });
    expect(result.decision).toBe("pending");
    expect(result.reasons).toEqual(["CI check `lint` (app 15368) is running (attempt 1)."]);
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass"), ci(1, "pending", { source: "lint" })], signedOff: false }).decision).toBe("pending");
  });

  it("test_ac_005: under a new policy the old revision's passes aren't passed in, so a newly required check keeps it pending (adversarial test 10)", () => {
    const stricter = policy({ requiredCiChecks: [{ appId: CI_APP, name: "verify" }, { appId: CI_APP, name: "lint" }] });
    expect(evaluateGate({ policy: stricter, evidence: [ci(1, "pass")], signedOff: false })).toEqual({
      decision: "pending",
      reasons: ["CI check `lint` (app 15368) hasn't reported on this revision yet. If it already ran, re-run it: runs from before the rules or the base branch changed don't count."],
    });
  });

  it("test_ac_010: two producers' same-named checks are separate requirements; neither can stand in for the other (Codex P1)", () => {
    const OTHER = 4242;
    const both = policy({ requiredCiChecks: [{ appId: CI_APP, name: "verify" }, { appId: OTHER, name: "verify" }] });
    // One producer passed, the other hasn't reported.
    expect(evaluateGate({ policy: both, evidence: [ci(1, "pass")], signedOff: false }).decision).toBe("pending");
    // The other producer failed; a newer pass from the first producer doesn't hide it.
    const result = evaluateGate({ policy: both, evidence: [ci(1, "fail", { producerAppId: OTHER }), ci(2, "pass")], signedOff: false });
    expect(result.decision).toBe("fail");
    expect(result.reasons[0]).toMatch(/app 4242/);
    expect(evaluateGate({ policy: both, evidence: [ci(1, "pass", { producerAppId: OTHER }), ci(1, "pass")], signedOff: false }).decision).toBe("pass");
  });

  it("a failure is shown even while another piece still runs", () => {
    const p = policy({ requiredCiChecks: [{ appId: CI_APP, name: "verify" }, { appId: CI_APP, name: "lint" }] });
    const result = evaluateGate({ policy: p, evidence: [ci(1, "fail"), ci(1, "running", { source: "lint" })], signedOff: false });
    expect(result.decision).toBe("fail");
    expect(result.reasons).toHaveLength(2);
  });

  it("an errored attempt counts as a failure, never a pass", () => {
    expect(evaluateGate({ policy: policy(), evidence: [ci(1, "error")], signedOff: false }).decision).toBe("fail");
  });

  it("fails closed when the policy requires nothing", () => {
    const empty = policy({ requiredCiChecks: [] });
    expect(evaluateGate({ policy: empty, evidence: [ci(1, "pass")], signedOff: false }).decision).toBe("pending");
  });

  it("scans: a blocking secret finding fails even when the scan 'passed'; a missing scan waits; warn-only pattern findings never block", () => {
    const p = policy({ secretScan: "block", patternScan: "warn" });
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass")], signedOff: false }).decision).toBe("pending");
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass"), scan("secret_scan", "pass", 1)], signedOff: false }).decision).toBe("fail");
    const warned = evaluateGate({ policy: p, evidence: [ci(1, "pass"), scan("secret_scan", "pass"), scan("pattern_scan", "pass", 2)], signedOff: false });
    expect(warned.decision).toBe("pass");
    expect(warned.reasons.at(-1)).toMatch(/warning only/);
  });

  it("model reviews: the quorum counts distinct passing families; a failed or invalid review fails the gate", () => {
    const p = policy({ minModelFamilies: 2 });
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass"), review("anthropic", 1, "pass")], signedOff: false }).decision).toBe("pending");
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass"), review("anthropic", 1, "pass"), review("amazon-nova", 1, "pass")], signedOff: false }).decision).toBe("pass");
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass"), review("anthropic", 1, "pass"), review("amazon-nova", 1, "error")], signedOff: false }).decision).toBe("fail");
    // A pass with blocking findings is a failure; an unknown family never counts toward the quorum.
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass"), review("anthropic", 1, "pass"), review("openai", 1, "pass", 1)], signedOff: false }).decision).toBe("fail");
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass"), review("anthropic", 1, "pass"), review(null, 1, "pass")], signedOff: false }).decision).toBe("pending");
  });

  it("sign-off comes after evidence is ready, and only then the gate passes", () => {
    const p = policy({ humanSignoff: true });
    expect(evaluateGate({ policy: p, evidence: [ci(1, "running")], signedOff: true }).decision).toBe("pending");
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass")], signedOff: false })).toEqual({
      decision: "pending",
      reasons: ["Evidence ready; waiting for a human to sign off on this revision."],
    });
    expect(evaluateGate({ policy: p, evidence: [ci(1, "pass")], signedOff: true }).decision).toBe("pass");
  });

  it("latestAttempts keeps the highest counting attempt per (kind, source)", () => {
    const latest = latestAttempts([ci(1, "pass"), ci(3, "fail"), ci(2, "running"), ci(4, "pass", { counts: false }), ci(5, "pass", { producerAppId: 4242 })]);
    expect([...latest.values()]).toEqual([ci(3, "fail"), ci(5, "pass", { producerAppId: 4242 })]);
  });
});
