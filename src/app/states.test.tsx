import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { recorded, type Dashboard, type Pull } from "../lib/dashboard/data";
import { DashboardView } from "./dashboard";
import { DashboardLoading } from "./dashboard-loading";
import ErrorPage from "./error";
import NotFound from "./not-found";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }));

const render = (data: Dashboard) => renderToStaticMarkup(<DashboardView data={data} />);
const passMarks = /Gate passed|class="(badge|mark|panel gate) pass"/;

describe("page states", () => {
  it("error page offers a retry, hides the error and never looks like a pass", () => {
    const html = renderToStaticMarkup(<ErrorPage error={new Error("password=hunter2 at db.internal")} retry={() => {}} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Try again");
    expect(html).toContain("does not mean a check passed");
    expect(html).not.toMatch(/hunter2|db\.internal/);
    expect(html).not.toMatch(passMarks);
  });

  it("not-found page links back to the dashboard", () => {
    const html = renderToStaticMarkup(<NotFound />);
    expect(html).toContain("Page not found");
    expect(html).toMatch(/href="\/"[^>]*>Go to the dashboard/);
  });

  it("loading page explains the product in plain text and shows no result", () => {
    const html = renderToStaticMarkup(<DashboardLoading />);
    expect(html).toContain("blocks a pull request until fresh CI checks");
    expect(html).toContain("Loading review evidence");
    expect(html).not.toMatch(passMarks);
  });

  it("an unavailable ledger says the results are recorded and offers a retry", () => {
    const html = render({ source: "unavailable", pulls: recorded });
    expect(html).toContain("Ledger unavailable. Showing the recorded demo.");
    expect(html).toContain("not the current state");
    expect(html).toContain("Try again");
    expect(html).not.toContain("Gate passed");
  });

  it("an empty ledger and an empty revision both say so without a pass", () => {
    const none = render({ source: "ledger", pulls: [] });
    expect(none).toContain("No demo evidence yet");
    expect(none).toContain("None recorded yet");
    expect(none).not.toMatch(passMarks);

    const bare: Pull = {
      ...recorded[0],
      revisions: [{ current: true, signed: false, decision: "pending", time: null, checks: [] }],
    };
    const html = render({ source: "ledger", pulls: [bare] });
    expect(html).toContain("No evidence recorded yet.");
    expect(html).toContain("No model reviews recorded yet.");
    expect(html).toContain("Gate pending");
    expect(html).not.toMatch(passMarks);
  });
});
