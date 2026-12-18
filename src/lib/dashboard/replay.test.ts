import { expect, it } from "vitest";
import { recorded } from "./data";
import { replayFrame, stages } from "./replay";

it("AC-121 starts with the recorded failure, not a synthetic approval", () => {
  const first = replayFrame("recording", "head");
  expect(first.checks).toEqual(recorded.find((p) => p.number === 5)!.revisions[0].checks);
  expect(first.decision).toBe("fail");
  expect(first.signed).toBeNull();
  expect(first.checks.filter((c) => c.kind === "model_review").map((c) => c.status)).toEqual(["fail", "fail"]);
});

it.each(["head", "base"] as const)(
  "AC-122 a changed %s invalidates all old approvals until fresh sign-off",
  (change) => {
    const frames = stages.map((stage) => replayFrame(stage, change));
    expect(frames.map((f) => f.decision)).toEqual(["fail", "pending", "pass", "pending", "pending", "pass"]);
    const [, , green, stale, fresh, final] = frames;
    expect(stale.head === green.head).toBe(change !== "head");
    expect(stale.base === green.base).toBe(change !== "base");
    expect(stale.checks.every((c) => c.stale)).toBe(true);
    expect(stale.signed).toBe(false);
    expect(fresh.checks.filter((c) => !c.stale && c.kind === "model_review" && c.status === "pass")).toHaveLength(2);
    expect(fresh.signed).toBe(false);
    expect(final.signed).toBe(true);
  },
);

it("AC-123 AC-124 leaves visitor state and the original recording untouched after replay and reset", () => {
  const initial = structuredClone(recorded);
  const other = replayFrame("recording", "head");
  for (const stage of stages) replayFrame(stage, "base");
  expect(replayFrame("recording", "head")).toEqual(other);
  expect(recorded).toEqual(initial);
});
