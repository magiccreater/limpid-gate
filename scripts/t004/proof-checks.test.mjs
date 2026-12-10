import { describe, expect, it } from "vitest";
import { isGateRejection, isProofBase, rulesRequireGate } from "./proof-checks.mjs";

const GATE_405 = {
  ok: false,
  status: 405,
  error: 'Repository rule violations found\n\nRequired status check "limpid/gate" is in progress.\n\n',
};

describe("isGateRejection", () => {
  it("accepts GitHub's 405 naming limpid/gate (the recorded T-004 response)", () => {
    expect(isGateRejection(GATE_405)).toBe(true);
  });
  it("rejects an unrelated 409 (Codex repro, PR #6)", () => {
    expect(isGateRejection({ ok: false, status: 409, error: "Head branch was modified. Review and try the merge again." })).toBe(false);
  });
  it("rejects a 405 for another required check or another reason", () => {
    expect(isGateRejection({ ok: false, status: 405, error: 'Required status check "verify" is expected.' })).toBe(false);
    expect(isGateRejection({ ok: false, status: 405, error: "Pull Request is not mergeable" })).toBe(false);
  });
  it("rejects a success, a missing response and a network error", () => {
    expect(isGateRejection({ ok: true, status: 200, error: null })).toBe(false);
    expect(isGateRejection(null)).toBe(false);
    expect(isGateRejection({ ok: false, status: 0, error: "connect ETIMEDOUT" })).toBe(false);
  });
});

describe("rulesRequireGate", () => {
  const rule = (context, integration_id) => ({ type: "required_status_checks", parameters: { required_status_checks: [{ context, integration_id }] } });
  it("needs limpid/gate pinned to our App id", () => {
    expect(rulesRequireGate([rule("limpid/gate", 6143323)], 6143323)).toBe(true);
    expect(rulesRequireGate([rule("limpid/gate", 999)], 6143323)).toBe(false);
    expect(rulesRequireGate([rule("limpid/gate", undefined)], 6143323)).toBe(false);
    expect(rulesRequireGate([rule("verify", 6143323)], 6143323)).toBe(false);
    expect(rulesRequireGate([], 6143323)).toBe(false);
  });
});

describe("isProofBase", () => {
  it("only allows disposable proof-base/ branches", () => {
    expect(isProofBase("proof-base/t004-x")).toBe(true);
    expect(isProofBase("main")).toBe(false);
    expect(isProofBase("proof-base/")).toBe(false);
  });
});
