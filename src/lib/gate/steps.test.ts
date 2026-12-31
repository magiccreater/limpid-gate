import { describe, expect, it } from "vitest";
import { QUANTUM_CRYPTO_SOURCE, WEAK_CRYPTO_SOURCE, type Evidence, type GatePolicy } from "../contracts";
import { evaluateGate } from "./evaluate";
import { blockedBy, gateSteps } from "./steps";

const NOVA = "apac.amazon.nova-pro-v1:0";
const QWEN = "qwen.qwen3-coder-480b-a35b-v1:0";
const CLAUDE = "au.anthropic.claude-haiku-5-5";
const policy: GatePolicy = {
  requiredCiChecks: [{ appId: 1, name: "verify" }], secretScan: "block", patternScan: "warn", weakCrypto: "block", quantumCrypto: "warn",
  minModelFamilies: 2, reviewerModels: [NOVA, QWEN], authorFamily: "anthropic", humanSignoff: true,
};
const item = (over: Partial<Evidence>): Evidence => ({ kind: "ci_check", source: "verify", producerAppId: null, attemptNum: 1, status: "pass", blockingCount: 0, modelFamily: null, modelId: null, counts: true, ...over });
const ci = item({ producerAppId: 1 });
const secret = item({ kind: "secret_scan", source: "limpid-scanner" });
const weak = item({ kind: "pattern_scan", source: WEAK_CRYPTO_SOURCE });
const nova = item({ kind: "model_review", source: "amazon-nova", modelId: NOVA, modelFamily: "amazon-nova" });
const qwen = item({ kind: "model_review", source: "qwen", modelId: QWEN, modelFamily: "qwen" });
const steps = (evidence: Evidence[], signedOff = false, over: Partial<GatePolicy> = {}) => gateSteps({ policy: { ...policy, ...over }, evidence, signedOff });
const status = (list: ReturnType<typeof steps>) => Object.fromEntries(list.map((s) => [s.name, s.status]));

describe("gate steps", () => {
  it("says CI must run again when nothing else is missing", () => {
    const list = steps([secret, weak, nova, qwen]);
    expect(status(list)).toEqual({ "CI: verify": "action", "Security scan": "passed", "AI review: Amazon Nova": "passed", "AI review: Qwen": "passed", "Human sign-off": "waiting" });
    expect(list[0].note).toContain("re-run it on GitHub");
    expect(blockedBy(list)).toEqual({ title: "Something needs you", text: "Waiting on: CI: verify. See what to do below." });
  });

  it("names every failure first, then what is running, then what hasn't started", () => {
    const failing = steps([{ ...ci, status: "running" }, { ...secret, blockingCount: 1 }, weak, { ...nova, status: "fail", blockingCount: 2 }]);
    expect(status(failing)).toMatchObject({ "CI: verify": "running", "Security scan": "failed", "AI review: Amazon Nova": "failed", "AI review: Qwen": "waiting" });
    expect(failing[1].note).toBe("Secret scan: 1 blocking problem. Fix it and push a new commit.");
    expect(blockedBy(failing)!.text).toBe("Needs fixing: Security scan, AI review: Amazon Nova.");
    expect(blockedBy(steps([{ ...ci, status: "running" }, secret, weak, nova]))!.title).toBe("Checks are running");
    expect(blockedBy(steps([ci]))!.title).toBe("Waiting for checks to start");
  });

  it("doesn't promise a review that a failure or missing setup may have stopped", () => {
    const qwenNote = (list: ReturnType<typeof steps>) => list.find((s) => s.name === "AI review: Qwen")!.note;
    expect(qwenNote(steps([ci, secret, weak]))).toContain("starts at the next push");
    const held = [
      steps([ci, { ...secret, blockingCount: 1 }, weak]), // the server may skip reviews of a change a scan blocks
      steps([ci, secret, weak], false, { authorFamily: null }), // no known author: no review runs
      steps([ci, secret, weak], false, { authorFamily: "amazon-nova" }), // too few independent families
      steps([ci, secret, weak, { ...nova, status: "fail" }]),
    ];
    for (const list of held) expect(qwenNote(list)).toBe("Hasn't run. Fix what is blocking above first.");
  });

  it("opens the sign-off only when everything else passed", () => {
    expect(steps([ci, secret, weak, nova, qwen]).at(-1)).toMatchObject({ kind: "signoff", status: "action" });
    expect(steps([ci, secret, weak, nova, qwen], true).at(-1)).toMatchObject({ status: "passed" });
    expect(steps([ci, secret, weak, nova], true).at(-1)).toMatchObject({ status: "waiting" });
    expect(blockedBy(steps([ci, secret, weak, nova, qwen]))).toBeNull();
  });

  it("agrees with the gate for every mix of policy and evidence", () => {
    // Small deterministic generator, so a failure can be repeated.
    let seed = 7;
    const pick = <T,>(from: readonly T[]): T => from[(seed = (seed * 48271) % 2147483647) % from.length];
    const states = ["pass", "pass", "pass", "pass", "fail", "error", "pending", "running"] as const;
    const pool = [ci, { ...ci, producerAppId: 2 }, secret, item({ kind: "pattern_scan", source: "limpid-scanner" }), weak, item({ kind: "pattern_scan", source: QUANTUM_CRYPTO_SOURCE }),
      nova, qwen, item({ kind: "model_review", source: "anthropic", modelId: CLAUDE, modelFamily: "anthropic" }), item({ kind: "model_review", source: "mistral", modelFamily: "mistral" })];
    let passes = 0;
    for (let i = 0; i < 10_000; i++) {
      const p: GatePolicy = {
        requiredCiChecks: pick([[], [{ appId: 1, name: "verify" }], [{ appId: 1, name: "verify" }, { appId: 2, name: "verify" }]]),
        secretScan: pick(["block", "off"]), patternScan: pick(["block", "warn", "off"]), weakCrypto: pick(["block", "warn", "off", undefined]), quantumCrypto: pick(["block", "warn", undefined]),
        minModelFamilies: pick([0, 1, 2, 3]), reviewerModels: pick([undefined, [], [NOVA, QWEN], [NOVA, CLAUDE], [NOVA, QWEN, CLAUDE]]), authorFamily: pick([undefined, null, "anthropic", "qwen"]), humanSignoff: true,
      };
      const evidence = pool.filter(() => pick([true, true, true, false])).map((e) => ({ ...e, status: pick(states), blockingCount: pick([0, 0, 0, 0, 1]), attemptNum: pick([1, 2]), counts: pick([true, true, true, false]) }));
      const list = gateSteps({ policy: p, evidence, signedOff: true });
      const pass = evaluateGate({ policy: p, evidence, signedOff: true }).decision === "pass";
      if (list.every((s) => s.status === "passed") !== pass) throw new Error(`the steps and the gate disagree: ${JSON.stringify({ pass, p, evidence, list })}`);
      expect(blockedBy(list) === null).toBe(pass);
      if (pass) passes++;
    }
    expect(passes).toBeGreaterThan(50); // both outcomes were really tried
  });
});
