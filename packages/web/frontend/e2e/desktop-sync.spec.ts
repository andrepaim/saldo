import { expect, test } from "./browser";
import { minutesAgo, mockDesktopHost, syncStatus } from "./desktop-host";

test.describe("desktop sync status", () => {
  test("shows the last update, runs Sync now and reloads the page's data when it ends", async ({ page }) => {
    let polls = 0;
    const mock = await mockDesktopHost(page, { on: {
      "POST /api/sync/run": (_, host) => { host.sync = { ...host.sync, running: true }; return { status: 202, json: host.sync }; },
      "GET /api/sync": (_, host) => {
        if (host.sync.running && ++polls >= 3) host.sync = { ...host.sync, running: false, lastRun: { at: new Date().toISOString(), ok: true }, lastSuccessAt: new Date().toISOString() };
        return { json: host.sync };
      },
    } });
    const flowLoads: string[] = [];
    page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/flows") flowLoads.push(request.url()); });
    await page.goto("/");
    const indicator = page.locator(".sync-indicator");
    await expect(indicator.getByRole("status")).toHaveText("Updated 5 minutes ago");
    await expect(page.locator(".sync")).toHaveCount(0);
    await expect.poll(() => flowLoads.length).toBeGreaterThan(0);
    const before = flowLoads.length;

    await indicator.getByRole("button", { name: "Sync now" }).click();
    await expect(indicator.getByRole("status")).toHaveText("Updating from your banks…");
    await expect(indicator.getByRole("button", { name: "Syncing…" })).toBeDisabled();
    await expect(indicator.getByRole("status")).toHaveText("Updated just now");
    await expect(indicator.getByRole("button", { name: "Sync now" })).toBeEnabled();
    await expect.poll(() => flowLoads.length).toBeGreaterThan(before);
    expect(mock.sent("POST", "/api/sync/run")).toHaveLength(1);
    await expect(page.locator(".sync-banner")).toHaveCount(0);
  });

  test("a failed run with a credentials error links to Settings", async ({ page }) => {
    await mockDesktopHost(page, { sync: syncStatus({ lastRun: { at: minutesAgo(30), ok: false, error: "Pluggy did not accept the Client ID and Client Secret.", kind: "credentials" }, lastSuccessAt: minutesAgo(26 * 60) }) });
    await page.goto("/");
    await expect(page.locator(".sync-indicator").getByRole("status")).toHaveText("Last update failed");
    const banner = page.locator(".sync-banner");
    await expect(banner).toHaveAttribute("role", "alert");
    await expect(banner).toContainText("Saldo could not update your data 30 minutes ago.");
    await expect(banner).toContainText("Pluggy did not accept the Client ID and Client Secret.");
    await expect(banner).toContainText("Your Pluggy Client ID or Client Secret may have changed. Check them in Settings.");
    await banner.getByRole("button", { name: "Open Settings" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    // On Settings itself the banner stays, pointing at the section below instead of linking to the page it is on.
    await expect(banner.getByRole("button", { name: "Open Settings" })).toHaveCount(0);
    await expect(banner).toContainText("Check them under Pluggy connection below.");
  });

  test("a failed run that could not reach Pluggy gives retry advice and no Settings link", async ({ page }) => {
    await mockDesktopHost(page, { sync: syncStatus({ lastRun: { at: minutesAgo(10), ok: false, error: "Could not reach Pluggy. Check the internet connection and try again.", kind: "network" }, lastSuccessAt: minutesAgo(3 * 60) }) });
    await page.goto("/");
    const banner = page.locator(".sync-banner");
    await expect(banner).toContainText("Could not reach Pluggy. Check the internet connection and try again.");
    await expect(banner).toContainText("Next sync in 5 hours. You can also choose Sync now. Your data was last updated 3 hours ago.");
    await expect(banner.getByRole("button")).toHaveCount(0);
  });

  test("the cause comes from the run's kind, not from words in its text", async ({ page }) => {
    // Text that mentions the keys, from a run whose cause was something else.
    await mockDesktopHost(page, { sync: syncStatus({ lastRun: { at: minutesAgo(10), ok: false, error: "Pluggy refused a request (HTTP 401). Try again later.", kind: "other" }, lastSuccessAt: minutesAgo(3 * 60) }) });
    await page.goto("/");
    const banner = page.locator(".sync-banner");
    await expect(banner).toContainText("Next sync in 5 hours. You can also choose Sync now. Your data was last updated 3 hours ago.");
    await expect(banner.getByRole("button")).toHaveCount(0);
  });

  test("a sync that cannot start says why", async ({ page, allowFailure }) => {
    allowFailure("POST /api/sync/run", 500);
    await mockDesktopHost(page, { on: { "POST /api/sync/run": () => ({ status: 500, json: { error: "Invented sync refusal" } }) } });
    await page.goto("/");
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.locator(".sync-banner")).toContainText("Invented sync refusal");
    await expect(page.locator(".sync-indicator").getByRole("button", { name: "Sync now" })).toBeEnabled();
  });
});
