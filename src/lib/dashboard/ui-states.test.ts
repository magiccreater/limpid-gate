import { describe, expect, it } from "vitest";
import { reviewSummary, type Check, type Status } from "./data";
import { isPullNumber } from "./signoff-client";

const review = (status: Status, more: Partial<Check> = {}): Check => ({
  kind: "model_review",
  name: "Nova Pro",
  status,
  blocks: 0,
  micros: 0,
  attempt: 1,
  stale: false,
  time: null,
  ...more,
});

describe("reviewSummary", () => {
  it("only says nothing was found when the review passed", () => {
    expect(reviewSummary(review("pass"))).toBe("No blocking findings recorded for this attempt.");
    for (const status of ["fail", "error", "pending", "running"] as const) {
      expect(reviewSummary(review(status))).not.toMatch(/no blocking findings/i);
    }
    expect(reviewSummary(review("error"))).toMatch(/counts as a failure/);
    expect(reviewSummary(review("running"))).toMatch(/does not count yet/);
  });

  it("reports findings and recorded detail first, whatever the status", () => {
    expect(reviewSummary(review("pass", { blocks: 1 }))).toBe("1 blocking finding reported for this revision.");
    expect(reviewSummary(review("error", { blocks: 2 }))).toBe("2 blocking findings reported for this revision.");
    expect(reviewSummary(review("fail", { detail: "Recorded text." }))).toBe("Recorded text.");
  });
});

describe("isPullNumber", () => {
  it("accepts exactly what the sign-off API accepts", () => {
    for (const ok of ["1", "99", "123456789"]) expect(isPullNumber(ok)).toBe(true);
    for (const bad of ["", "0", "07", "-1", "1.5", "abc", "5abc", "1 ", "%31", "1234567890"]) {
      expect(isPullNumber(bad)).toBe(false);
    }
  });
});
