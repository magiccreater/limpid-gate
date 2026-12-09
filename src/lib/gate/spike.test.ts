import { describe, expect, it } from "vitest";
import { decideGate, parseTrustedChecks, type ObservedCheckRun } from "./spike";

const head = "a".repeat(40);
const old = "b".repeat(40);
const two = parseTrustedChecks("15368:test,15368:lint");

let nextId = 1;
const run = (over: Partial<ObservedCheckRun>): ObservedCheckRun => ({
  id: nextId++,
  name: "test",
  headSha: head,
  status: "completed",
  conclusion: "success",
  producerAppId: 15368,
  ...over,
});

describe("parseTrustedChecks", () => {
  it("parses pairs and drops malformed entries", () => {
    expect(parseTrustedChecks("15368:verify, x:y, 1:, 42:lint:strict")).toEqual([
      { appId: 15368, name: "verify" },
      { appId: 42, name: "lint:strict" },
    ]);
    expect(parseTrustedChecks(undefined)).toEqual([]);
  });
});

describe("decideGate", () => {
  it("passes only when every trusted check passed on the head commit", () => {
    expect(decideGate(head, [run({ name: "test" }), run({ name: "lint" })], two).kind).toBe("pass");
  });

  it("does not pass when one trusted check passed and another failed (Gemini review, PR #4)", () => {
    const verdict = decideGate(head, [run({ name: "test", conclusion: "failure" }), run({ name: "lint" })], two);
    expect(verdict.kind).toBe("fail");
  });

  it("stays pending while a trusted check is missing or still running", () => {
    expect(decideGate(head, [run({ name: "lint" })], two).kind).toBe("pending");
    expect(decideGate(head, [run({ name: "lint" }), run({ name: "test", status: "in_progress", conclusion: null })], two).kind).toBe(
      "pending",
    );
  });

  it("ignores a same-named check from an untrusted producer", () => {
    const runs = [run({ name: "test", producerAppId: 999 }), run({ name: "lint" })];
    expect(decideGate(head, runs, two).kind).toBe("pending");
  });

  it("ignores evidence for an older commit", () => {
    const runs = [run({ name: "test", headSha: old }), run({ name: "lint", headSha: old })];
    expect(decideGate(head, runs, two).kind).toBe("pending");
  });

  it("uses the newest run of a check: a failing re-run after a pass fails the gate", () => {
    const runs = [run({ name: "test" }), run({ name: "lint" }), run({ name: "test", conclusion: "failure" })];
    expect(decideGate(head, runs, two).kind).toBe("fail");
  });

  it("stays pending when nothing is trusted", () => {
    expect(decideGate(head, [run({})], []).kind).toBe("pending");
  });
});
