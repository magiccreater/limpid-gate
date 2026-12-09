import { describe, expect, it } from "vitest";
import { judgeCheckRun, parseTrustedChecks } from "./spike";

const trusted = parseTrustedChecks("15368:verify");
const head = "a".repeat(40);

describe("parseTrustedChecks", () => {
  it("parses pairs and drops malformed entries", () => {
    expect(parseTrustedChecks("15368:verify, x:y, 1:, 42:lint:strict")).toEqual([
      { appId: 15368, name: "verify" },
      { appId: 42, name: "lint:strict" },
    ]);
    expect(parseTrustedChecks(undefined)).toEqual([]);
  });
});

describe("judgeCheckRun", () => {
  it("passes a trusted success on the current head", () => {
    const run = { name: "verify", headSha: head, conclusion: "success", producerAppId: 15368 };
    expect(judgeCheckRun(run, head, trusted).kind).toBe("pass");
  });

  it("fails a trusted failure on the current head", () => {
    const run = { name: "verify", headSha: head, conclusion: "failure", producerAppId: 15368 };
    expect(judgeCheckRun(run, head, trusted).kind).toBe("fail");
  });

  it("ignores a check with the right name from another producer", () => {
    const run = { name: "verify", headSha: head, conclusion: "success", producerAppId: 999 };
    expect(judgeCheckRun(run, head, trusted).kind).toBe("ignore");
  });

  it("ignores evidence for an older commit", () => {
    const run = { name: "verify", headSha: "b".repeat(40), conclusion: "success", producerAppId: 15368 };
    expect(judgeCheckRun(run, head, trusted).kind).toBe("ignore");
  });
});
