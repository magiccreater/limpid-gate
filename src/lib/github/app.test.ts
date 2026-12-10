import { describe, expect, it } from "vitest";
import { CHECK_RUNS_PER_PAGE, collectCheckRunPages, type ApiCheckRun } from "./app";

const run = (id: number, conclusion = "success"): ApiCheckRun => ({
  id,
  name: "verify",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion,
  app: { id: 15368 },
});

/** GitHub-like pager over a fixed list of runs. */
function pager(all: ApiCheckRun[], totalCount = all.length) {
  const calls: number[] = [];
  const fetchPage = async (page: number) => {
    calls.push(page);
    const start = (page - 1) * CHECK_RUNS_PER_PAGE;
    return { total_count: totalCount, check_runs: all.slice(start, start + CHECK_RUNS_PER_PAGE) };
  };
  return { fetchPage, calls };
}

describe("collectCheckRunPages", () => {
  it("reads every page, so a newest failing run on page 3 is not dropped (Gemini, PR #4)", async () => {
    const all = Array.from({ length: 250 }, (_, i) => run(i + 1));
    all[249] = run(250, "failure");
    const { fetchPage, calls } = pager(all);
    const list = await collectCheckRunPages(fetchPage);
    expect(calls).toEqual([1, 2, 3]);
    expect(list.complete).toBe(true);
    expect(list.runs).toHaveLength(250);
    expect(list.runs.find((r) => r.id === 250)?.conclusion).toBe("failure");
  });

  it("stops after one call when the commit has no runs", async () => {
    const { fetchPage, calls } = pager([]);
    const list = await collectCheckRunPages(fetchPage);
    expect(calls).toEqual([1]);
    expect(list).toEqual({ runs: [], totalCount: 0, complete: true });
  });

  it("reports incomplete when the page cap is reached", async () => {
    const { fetchPage, calls } = pager(Array.from({ length: 450 }, (_, i) => run(i + 1)));
    const list = await collectCheckRunPages(fetchPage, 3);
    expect(calls).toEqual([1, 2, 3]);
    expect(list.complete).toBe(false);
    expect(list.totalCount).toBe(450);
  });

  it("de-duplicates a run that shifted onto the next page, and still reports a gap as incomplete", async () => {
    const pages = [
      Array.from({ length: CHECK_RUNS_PER_PAGE }, (_, i) => run(i + 1)),
      [run(100), run(101)], // run 100 repeated after a shift; GitHub says 102 exist
    ];
    const list = await collectCheckRunPages(async (page) => ({ total_count: 102, check_runs: pages[page - 1] ?? [] }));
    expect(list.runs).toHaveLength(101);
    expect(list.complete).toBe(false);
  });
});
