import { expect, test } from "./browser";
import { mockDesktopHost } from "./desktop-host";

// Control the order of completion without relying on the relative speed of two requests.
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

const pixSummary = (url: URL) => url.pathname === "/api/flows" && url.searchParams.get("source") === "method:pix";

test("a late failed Spending summary cannot replace a newer selection", async ({ page, allowFailure }) => {
  await mockDesktopHost(page);
  const delayed = gate();
  allowFailure("GET /api/flows", 503);
  await page.route(pixSummary, async (route) => {
    await delayed.wait;
    await route.fulfill({ status: 503, json: { error: "Superseded PIX summary" } });
  });
  try {
    await page.goto("/#spending");
    const metric = page.locator(".flow-head .metric strong");
    await expect(metric).toBeVisible();
    const original = await metric.innerText();
    const filters = page.getByRole("group", { name: "Paid with" });
    const pending = page.waitForRequest((request) => pixSummary(new URL(request.url())));
    await filters.getByRole("button", { name: "PIX", exact: true }).click();
    await pending;
    const fresh = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/flows" && !url.searchParams.has("source") && response.ok();
    });
    await filters.getByRole("button", { name: "All", exact: true }).click();
    await (await fresh).finished();
    await expect(metric).toHaveText(original);
    const stale = page.waitForResponse((response) => pixSummary(new URL(response.url())));
    delayed.release();
    await (await stale).finished();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(filters.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(metric).toHaveText(original);
  } finally { delayed.release(); }
});

test("a transport timeout hides the old total and retry uses the same payment filter", async ({ page, allowFailure }) => {
  await mockDesktopHost(page);
  allowFailure("GET /api/flows", "net::ERR_TIMED_OUT");
  const requests: string[] = [];
  await page.route(pixSummary, (route) => {
    requests.push(route.request().url());
    return requests.length === 1 ? route.abort("timedout") : route.continue();
  });
  await page.goto("/#spending");
  const metric = page.locator(".flow-head .metric strong");
  await expect(metric).toBeVisible();
  const all = await metric.innerText();
  const pix = page.getByRole("button", { name: "PIX", exact: true });
  await pix.click();
  const retry = page.getByRole("alert").getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(metric).toHaveCount(0);
  expect(requests).toHaveLength(1);
  await retry.click();
  await expect(metric).toBeVisible();
  await expect(metric).not.toHaveText(all);
  await expect(pix).toHaveAttribute("aria-pressed", "true");
  await expect(retry).toHaveCount(0);
  expect(requests).toEqual([requests[0], requests[0]]);
});

test("a stalled Review read times out and Refresh recovers without submitting a decision", async ({ page, allowFailure }) => {
  await page.clock.install();
  await mockDesktopHost(page);
  const stalled = gate();
  const reads: string[] = [], writes: string[] = [];
  allowFailure("GET /api/classification/review", "net::ERR_ABORTED");
  await page.route("**/api/classification/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      writes.push(request.method());
      return route.fulfill({ status: 405, json: {} });
    }
    reads.push(request.url());
    if (reads.length === 1) {
      await stalled.wait;
      return route.fulfill({ json: {} });
    }
    return route.continue();
  });
  try {
    await page.goto("/#review");
    await expect(page.locator(".classification-review .loading")).toBeVisible();
    await expect.poll(() => reads.length).toBe(1);
    await page.clock.fastForward(15_001);
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Loading the review data timed out");
    expect(reads).toHaveLength(1);
    await alert.getByRole("button", { name: "Refresh" }).click();
    await expect(page.locator(".review-scope-counts")).toBeVisible();
    await expect(alert).toHaveCount(0);
    expect(reads).toEqual([reads[0], reads[0]]);
    expect(writes).toHaveLength(0);
  } finally {
    stalled.release();
    await page.unrouteAll({ behavior: "wait" });
  }
});
