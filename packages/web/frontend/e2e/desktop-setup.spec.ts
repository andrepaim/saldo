import { expect, test } from "./browser";
import { mockDesktopHost, syncStatus } from "./desktop-host";

// No keys, and a ledger that has never held data.
const unconfigured = () => ({
  sync: syncStatus({ configured: false, lastRun: null, lastSuccessAt: null, nextRunAt: null }),
  pluggy: { configured: false, clientIdHint: null, itemIds: [] },
  meta: { lastSyncedAt: null, itemCount: 0 },
});

test.describe("desktop first-run setup", () => {
  test("a failed test is shown next to the keys, then save and sync opens the dashboard", async ({ page }) => {
    let polls = 0;
    const mock = await mockDesktopHost(page, { ...unconfigured(), on: {
      "POST /api/settings/pluggy/test": (body) => body.clientSecret === "invented-wrong-secret"
        ? { json: { ok: false, error: "Pluggy did not accept the Client ID and Client Secret." } } : { json: { ok: true, items: 2 } },
      // The run request answers at once; the status then reports the run until it ends.
      "POST /api/sync/run": (_, host) => { host.sync = { ...host.sync, running: true }; polls = 0; return { status: 202, json: host.sync }; },
      "GET /api/sync": (_, host) => {
        if (host.sync.running && ++polls >= 2) host.sync = { ...host.sync, running: false, lastRun: { at: new Date().toISOString(), ok: true }, lastSuccessAt: new Date().toISOString() };
        return { json: host.sync };
      },
    } });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "Welcome to Saldo" })).toBeFocused();
    await expect(page.getByText("Saldo only reads. It cannot move money")).toBeVisible();
    await expect(page.getByRole("button", { name: "Spending", exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Open the Pluggy dashboard/ })).toHaveAttribute("href", "https://dashboard.pluggy.ai");
    await expect(page.getByRole("link", { name: /Open meu.pluggy.ai/ })).toHaveAttribute("target", "_blank");

    await page.getByRole("button", { name: "Save and sync" }).click();
    await expect(page.getByText("Enter the Client ID from your Pluggy application.")).toBeVisible();
    await expect(page.getByText("Enter the Client Secret from your Pluggy application.")).toBeVisible();
    await expect(page.getByText("Add at least one Item ID.")).toBeVisible();
    expect(mock.sent("PUT", "/api/settings/pluggy")).toHaveLength(0);

    await page.getByLabel("Client ID").fill("invented-client-0001");
    const secret = page.getByLabel("Client Secret", { exact: true });
    await secret.fill("invented-wrong-secret");
    await expect(secret).toHaveAttribute("type", "password");
    await page.getByRole("button", { name: "Show Client Secret" }).click();
    await expect(secret).toHaveAttribute("type", "text");
    await page.getByRole("button", { name: "Hide Client Secret" }).click();
    await page.getByLabel("Item IDs").fill("invented-item-1,\ninvented-item-2 invented-item-1");
    await expect(page.getByText("2 Item IDs entered.")).toBeVisible();

    await page.getByRole("button", { name: "Test connection" }).click();
    const keysStep = page.locator(".setup-steps > li").nth(0);
    await expect(keysStep.getByRole("alert")).toContainText("Pluggy did not accept the Client ID and Client Secret.");
    await expect(keysStep.getByRole("alert")).toContainText("Check that the Client ID and Client Secret match your application");
    expect(mock.sent("POST", "/api/settings/pluggy/test")[0].body).toEqual({ clientId: "invented-client-0001", clientSecret: "invented-wrong-secret", itemIds: ["invented-item-1", "invented-item-2"] });

    await secret.fill("invented-secret");
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByRole("status").filter({ hasText: "It works. Pluggy accepted the keys and can reach 2 bank connections." })).toBeVisible();
    await expect(keysStep.getByRole("alert")).toHaveCount(0);

    await page.getByRole("button", { name: "Save and sync" }).click();
    await expect(page.getByText("Reading your banks…")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await expect(page.locator(".sync-indicator")).toContainText("Updated just now");
    expect(mock.sent("PUT", "/api/settings/pluggy").map((item) => item.body)).toEqual([{ clientId: "invented-client-0001", clientSecret: "invented-secret", itemIds: ["invented-item-1", "invented-item-2"] }]);
    expect(mock.sent("POST", "/api/sync/run")).toHaveLength(1);
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  test("a first sync that fails stays on setup with the cause beside the Item IDs", async ({ page }) => {
    await mockDesktopHost(page, { ...unconfigured(), on: {
      "POST /api/sync/run": (_, host) => {
        host.sync = { ...host.sync, running: false, lastRun: { at: new Date().toISOString(), ok: false, error: "Pluggy could not find the Item ID. Check that it was copied in full.", kind: "item" } };
        return { status: 202, json: host.sync };
      },
    } });
    await page.goto("/");
    await page.getByLabel("Client ID").fill("invented-client-0001");
    await page.getByLabel("Client Secret", { exact: true }).fill("invented-secret");
    await page.getByLabel("Item IDs").fill("invented-item-9");
    await page.getByRole("button", { name: "Save and sync" }).click();
    const itemsStep = page.locator(".setup-steps > li").nth(2);
    await expect(itemsStep.getByRole("alert")).toContainText("The keys are saved, but the first sync did not finish: Pluggy could not find the Item ID. Check that it was copied in full.");
    await expect(itemsStep.getByRole("alert")).toContainText("Copy the Item IDs again");
    await expect(page.getByRole("button", { name: "Save and sync again" })).toBeEnabled();

    await page.getByRole("button", { name: "Open Saldo now" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    await expect(page.locator(".sync-banner")).toContainText("Pluggy could not find the Item ID.");
    await expect(page.locator(".sync-banner").getByRole("button", { name: "Open Settings" })).toBeVisible();
  });

  test("can be left without keys, to look around or to sync with the command-line tool", async ({ page }) => {
    const mock = await mockDesktopHost(page, unconfigured());
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "Welcome to Saldo" })).toBeVisible();
    await expect(page.getByText("Only looking around, or syncing with the saldo command-line tool?")).toBeVisible();
    await page.getByRole("button", { name: "Open Saldo without keys" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    await expect(page.locator(".sync-indicator")).toContainText("Not syncing, no keys");
    await expect(page.locator(".sync-indicator").getByRole("button", { name: "Sync now" })).toBeDisabled();
    expect(mock.sent("PUT", "/api/settings/pluggy")).toHaveLength(0);
    expect(mock.sent("POST", "/api/sync/run")).toHaveLength(0);
  });

  test("is only for a ledger that has never held data", async ({ page }) => {
    // Data the command-line tool synced, or any other rows in the ledger, open the dashboard without keys.
    const mock = await mockDesktopHost(page, { ...unconfigured(), sync: syncStatus({ configured: false, nextRunAt: null }) });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    await expect(page.locator(".sync-indicator")).toContainText("Not syncing, no keys. Updated");
    mock.sync = syncStatus({ configured: false, lastRun: null, lastSuccessAt: null, nextRunAt: null });
    mock.meta = { lastSyncedAt: "2026-08-01T10:00:00.000Z", itemCount: 1 };
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    mock.meta = { lastSyncedAt: null, itemCount: 0 };
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Welcome to Saldo" })).toBeVisible();
  });

  test("the setup screen and the dashboard each carry the hook the desktop self-test waits for", async ({ page, allowFailure }) => {
    const mock = await mockDesktopHost(page, unconfigured());
    await page.goto("/");
    const setup = page.getByTestId("saldo-setup");
    await expect(setup).toBeVisible();
    await expect(setup.getByRole("button", { name: "Save and sync" })).toBeEnabled();
    await expect(page.getByTestId("saldo-dashboard")).toHaveCount(0);
    await setup.getByRole("button", { name: "Open Saldo without keys" }).click();
    const dashboard = page.getByTestId("saldo-dashboard");
    await expect(dashboard).toBeVisible();
    await expect(dashboard.getByRole("heading", { level: 1 })).toHaveText("Spending");
    await expect(page.getByTestId("saldo-setup")).toHaveCount(0);
    // A host that cannot be asked shows neither, and says so through its own hook.
    allowFailure("GET /api/host", 500);
    mock.on["GET /api/host"] = () => ({ status: 500, json: { error: "Invented failure" } });
    await page.reload();
    await expect(page.getByTestId("saldo-start-failed")).toContainText("Saldo could not start");
    await expect(page.getByTestId("saldo-dashboard")).toHaveCount(0);
  });

  test("keys that cannot be saved are reported and nothing syncs", async ({ page, allowFailure }) => {
    allowFailure("PUT /api/settings/pluggy", 500);
    const mock = await mockDesktopHost(page, { ...unconfigured(), on: {
      "PUT /api/settings/pluggy": () => ({ status: 500, json: { error: "Invented storage failure" } }),
    } });
    await page.goto("/");
    await page.getByLabel("Client ID").fill("invented-client-0001");
    await page.getByLabel("Client Secret", { exact: true }).fill("invented-secret");
    await page.getByLabel("Item IDs").fill("invented-item-1");
    await page.getByRole("button", { name: "Save and sync" }).click();
    await expect(page.getByRole("alert")).toContainText("Saldo could not save the keys: Invented storage failure. Nothing was changed. Try again.");
    await expect(page.getByRole("heading", { level: 1, name: "Welcome to Saldo" })).toBeVisible();
    expect(mock.sent("POST", "/api/sync/run")).toHaveLength(0);
  });
});
