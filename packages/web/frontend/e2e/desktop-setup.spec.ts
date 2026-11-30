import { expect, test } from "@playwright/test";
import { mockDesktopHost, syncStatus } from "./desktop-host";

const unconfigured = () => ({
  sync: syncStatus({ configured: false, lastRun: null, lastSuccessAt: null, nextRunAt: null }),
  pluggy: { configured: false, clientIdHint: null, itemIds: [] },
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
    await expect(page.getByRole("button", { name: "Plan", exact: true })).toHaveCount(0);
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
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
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
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await expect(page.locator(".sync-banner")).toContainText("Pluggy could not find the Item ID.");
    await expect(page.locator(".sync-banner").getByRole("button", { name: "Open Settings" })).toBeVisible();
  });

  test("keys that cannot be saved are reported and nothing syncs", async ({ page }) => {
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
