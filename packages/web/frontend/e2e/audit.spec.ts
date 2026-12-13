import { expect, test } from "./browser";
import { mockDesktopHost, syncStatus, minutesAgo } from "./desktop-host";

// Only fixed-clock cases override the host zone. Ledger-backed cases share the server's local day.
test.describe("São Paulo calendar", () => {
  test.use({ timezoneId: "America/Sao_Paulo" });

  test("This month follows the local calendar before midnight", async ({ page }) => {
    await mockDesktopHost(page);
    await page.clock.setFixedTime(new Date("2026-10-31T22:30:00-03:00"));
    await page.goto("/");
    await page.getByRole("button", { name: "This month" }).click();
    expect(await page.getByLabel("From date").inputValue()).toBe("2026-10-01");
    expect(await page.getByLabel("To date").inputValue()).toBe("2026-10-31");
  });

  test("rolling ranges clamp to February and refresh on wake without replacing custom dates", async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-08-31T22:30:00-03:00"));
    await page.goto("/");
    const from = page.getByLabel("From date"), to = page.getByLabel("To date");
    await expect(from).toHaveValue("2026-02-28");
    await page.getByRole("button", { name: "This month" }).click();
    await page.clock.setFixedTime(new Date("2026-09-01T00:30:00-03:00"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(from).toHaveValue("2026-09-01");
    await to.fill("2026-09-08");
    await page.clock.setFixedTime(new Date("2026-10-01T12:00:00-03:00"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(from).toHaveValue("2026-09-01");
    await expect(to).toHaveValue("2026-09-08");
  });
});

test("desktop header fits a narrow window", async ({ page }) => {
  await mockDesktopHost(page);
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto("/");
  await expect(page.getByLabel("To date")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
});

test("a failed manual update with automatic sync off promises no retry", async ({ page }) => {
  await mockDesktopHost(page, { sync: syncStatus({ schedule: { kind: "off" }, nextRunAt: null,
    lastRun: { ok: false, at: minutesAgo(5), kind: "network", error: "Offline." } }) });
  await page.goto("/");
  await expect(page.locator(".sync-banner")).toContainText("Offline.");
  expect(await page.locator(".sync-banner").textContent()).not.toMatch(/will try again later/i);
  await expect(page.locator(".sync-banner")).toContainText("Automatic sync is off. Choose Sync now to retry.");
});

test("a status refresh failure does not reverse a successful removal message", async ({ page, allowFailure }) => {
  const host = await mockDesktopHost(page);
  await page.goto("/#settings");
  await page.getByRole("button", { name: "Remove these keys" }).click();
  allowFailure("GET /api/sync", 503);
  host.on["GET /api/sync"] = () => ({ status: 503, json: { error: "Status unavailable" } });
  const finished = page.waitForResponse((res) => res.url().endsWith("/api/sync") && res.status() === 503);
  await page.getByRole("button", { name: "Remove keys", exact: true }).click();
  await finished;
  await expect(page.getByText(/keys were removed/i)).toBeVisible();
  expect(host.pluggy.configured).toBe(false);
  await expect(page.getByText(/keys could not be removed/i)).toHaveCount(0, { timeout: 1500 });
  await expect(page.locator(".sync-indicator button")).toBeDisabled();
  await expect(page.getByText("No keys stored yet")).toBeVisible();
  delete host.on["GET /api/sync"];
  await page.getByRole("button", { name: "Refresh status" }).click();
  await expect(page.getByText(/could not refresh the sync status/i)).toHaveCount(0);
  expect(host.sent("DELETE", "/api/settings/pluggy")).toHaveLength(1);
});

test("a late sync response from a save cannot re-enable removed keys", async ({ page }) => {
  const host = await mockDesktopHost(page);
  await page.goto("/#settings");
  await page.getByRole("button", { name: "Change keys or Item IDs" }).click();
  await page.getByLabel("Item IDs").fill("invented-item-2");
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  host.on["GET /api/sync"] = async () => {
    delete host.on["GET /api/sync"];
    const old = host.sync;
    await held;
    return { json: old };
  };
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect.poll(() => Boolean(host.on["GET /api/sync"])).toBe(false);
  await page.getByRole("button", { name: "Remove these keys" }).click();
  const refreshed = page.waitForResponse("**/api/sync");
  await page.getByRole("button", { name: "Remove keys", exact: true }).click();
  await refreshed;
  await expect(page.locator(".sync-indicator button")).toBeDisabled();
  const late = page.waitForResponse("**/api/sync");
  release();
  await (await late).finished();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(page.locator(".sync-indicator button")).toBeDisabled();
});

test("returning to a healthy summary clears a failed list", async ({ page, allowFailure }) => {
  await mockDesktopHost(page);
  await page.goto("/#spending");
  await expect(page.locator(".flow-view-all")).toBeVisible();
  allowFailure("GET /api/flows/transactions", 503);
  await page.route("**/api/flows/transactions?*", (route) => route.fulfill({ status: 503, json: { error: "List unavailable" } }));
  await page.locator(".flow-view-all").click();
  await expect(page.getByText("List unavailable")).toBeVisible();
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Spending" }).click();
  await expect(page).toHaveURL(/#spending$/);
  await expect(page.locator(".flow-head .metric")).toBeVisible({ timeout: 2000 });
});

test("focus stays inside transaction details", async ({ page }) => {
  await mockDesktopHost(page);
  await page.goto("/#spending?view=transactions");
  await page.locator(".flow-open").first().click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect(await page.getByRole("dialog").evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("dialog").getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".flow-open").first()).toBeFocused();
});

test("unparseable purchase date leaves the transaction usable", async ({ page }) => {
  await mockDesktopHost(page);
  await page.route((url) => url.pathname === "/api/flows/transactions" && url.searchParams.get("direction") === "spending", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.rows[0].purchaseDate = "unknown";
    await route.fulfill({ response, json: body });
  });
  await page.goto("/#spending?view=transactions");
  await page.locator(".flow-open").first().click();
  await expect(page.getByRole("dialog")).toBeVisible({ timeout: 2000 });
  await expect(page.getByRole("dialog")).toContainText("Purchased—");
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Income", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Income");
  await page.unrouteAll({ behavior: "wait" });
});

test("missing status leaves Activity details usable", async ({ page }) => {
  await mockDesktopHost(page);
  await page.route("**/api/activity?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    Object.assign(body.rows[0], { status: null, currency: "USD", amount: 23.4 });
    await route.fulfill({ response, json: body });
  });
  await page.goto("/#activity");
  await page.locator("tbody tr").first().click();
  await expect(page.locator(".drawer")).toBeVisible({ timeout: 2000 });
  await expect(page.locator(".drawer-amount")).toHaveText("$23.40");
  await expect(page.locator(".drawer dt", { hasText: "Status" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("tbody tr").first().locator(".amount")).toHaveText(/^[+−]?\$23\.40$/);
});

test("empty and reversed date edits keep the last valid range until complete", async ({ page }) => {
  const requests: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/flows") requests.push(url);
  });
  await page.goto("/");
  await expect(page.locator(".flow-head .metric")).toBeVisible();
  const from = page.getByLabel("From date"), to = page.getByLabel("To date");
  await from.fill("");
  await to.fill("2026-10-31");
  await expect(page.locator(".range-warning")).toBeVisible();
  await from.fill("2026-11-01");
  await expect(page.locator(".range-warning")).toBeVisible();
  await from.fill("2026-10-01");
  await expect(page.locator(".range-warning")).toHaveCount(0);
  await expect.poll(() => requests.at(-1)?.searchParams.get("from")).toBe("2026-10-01");
  for (const { searchParams } of requests) {
    const start = searchParams.get("from"), end = searchParams.get("to");
    expect(start && end && start <= end).toBe(true);
  }
});

test("the Spending list can retry while its summary stays visible", async ({ page, allowFailure }) => {
  allowFailure("GET /api/flows/transactions", 503);
  await page.route("**/api/flows/transactions?*", (route) => route.fulfill({ status: 503, json: { error: "List unavailable" } }), { times: 1 });
  await page.goto("/#spending");
  await page.locator(".flow-view-all").click();
  await expect(page.getByText("List unavailable")).toBeVisible();
  await expect(page.locator(".flow-head .metric")).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator(".flow-open").first()).toBeVisible();
});

test("one card displays account currency and itemized exclusions", async ({ page }) => {
  await page.route("**/api/cards/*?*", async (route) => {
    if (new URL(route.request().url()).pathname === "/api/cards/spending") return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    body.card.currency = "EUR";
    body.statements = [
      { currency: "EUR", amount: 10, month: null, dueDate: null },
      { currency: "USD", amount: 25, month: "unknown", dueDate: "unknown" },
    ];
    body.foreign = [{ currency: "USD", amount: 23.4, count: 1, firstDate: "2026-10-01", lastDate: "2026-10-01" }];
    body.installments.foreign = [{ currency: "GBP", amount: 31.5, count: 1 }];
    await route.fulfill({ response, json: body });
  });
  await page.goto("/#cards");
  await page.locator(".card-tile:not(.all-cards)").first().click();
  await expect(page.locator(".metric", { hasText: "Spending (period)" })).toContainText("€");
  await expect(page.locator(".flow-note", { hasText: "Purchases excluded from EUR" })).toContainText("$23.40");
  await expect(page.locator(".flow-note", { hasText: "Installments excluded" })).toContainText("£31.50");
  const statements = page.locator(".card", { hasText: "Statement history" }).locator(".bar-list-label");
  await expect(statements).toHaveText(["—€10.00", "—$25.00"]);
});

for (const [name, sync] of Object.entries({
  normal: syncStatus(),
  failed: syncStatus({ lastRun: { ok: false, at: minutesAgo(10), kind: "network", error: "Offline." } }),
  disconnected: syncStatus({ configured: false, nextRunAt: null }),
})) {
  test(`desktop dates fit split-screen widths when sync is ${name}`, async ({ page }) => {
    await mockDesktopHost(page, { sync });
    await page.goto("/");
    await expect(page.locator(".flow-head .metric")).toBeVisible();
    for (const width of [640, 760, 761, 800, 900, 1024, 1280]) {
      await page.setViewportSize({ width, height: 600 });
      for (const field of ["From date", "To date"]) await expect(page.getByLabel(field)).toBeInViewport({ ratio: 1 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  });
}
