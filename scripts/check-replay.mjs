// Optional browser regression check. Run against a local production build only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const events = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
const storage = (page) => page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie]));
const fits = async (page) => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
async function open(width) {
  const page = await browser.newPage({ viewport: { width, height: 850 }, serviceWorkers: "block" });
  page.setDefaultTimeout(6000);
  page.on("pageerror", (err) => events.push(err.message));
  await page.goto("http://127.0.0.1:3181/", { waitUntil: "networkidle" });
  const initial = await storage(page);
  await page.route("**/*", (route) => {
    events.push(route.request().method() + " " + route.request().resourceType());
    return route.abort();
  });
  await button(page, "Replay a blocked merge").click();
  await page.getByText(/Recorded · PR #5/).waitFor();
  await fits(page);
  return { page, initial };
}
try {
  const other = await open(390);
  for (const width of [320, 768, 1440]) {
    const { page, initial } = await open(width);
    for (const change of ["New commit", "Base branch update"]) {
      if (change === "New commit") await button(page, "Simulate a fix").dblclick();
      else await button(page, "Simulate a fix").press("Enter");
      await page.locator("h1:focus").waitFor();
      await page.keyboard.press("Enter");
      await page.getByText("Gate pending", { exact: true }).waitFor();
      assert(await button(page, "Simulate sign-off").isDisabled());
      await page.keyboard.press("Tab");
      await page.keyboard.press("Space");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Space");
      await page.getByText("Gate passed", { exact: true }).waitFor();
      await page.getByLabel(change).check();
      await button(page, "Watch it go stale").click();
      await page.getByText(change === "New commit" ? "fix-2 → main-1" : "fix-1 → main-2", { exact: true }).waitFor();
      assert.equal(await page.getByText("Stale", { exact: true }).count(), 5);
      await fits(page);
      await button(page, "Run simulated checks").click();
      await page.getByText("Gate pending", { exact: true }).waitFor();
      assert(await button(page, "Simulate fresh sign-off").isDisabled());
      await page.getByRole("checkbox").check();
      await button(page, "Simulate fresh sign-off").click();
      await page.getByText("Gate passed", { exact: true }).waitFor();
      await button(page, "Reset").click();
      await page.getByText(/Recorded · PR #5/).waitFor();
    }
    await button(page, "Exit replay").click();
    await button(page, "Replay a blocked merge").waitFor();
    assert.equal(await storage(page), initial);
    assert.deepEqual(events, []);
    await page.close();
    console.log("Passed", width);
  }
  await other.page.getByText(/Recorded · PR #5/).waitFor();
  assert.equal(await storage(other.page), other.initial);
  assert.deepEqual(events, []);
} finally {
  await browser.close();
}
