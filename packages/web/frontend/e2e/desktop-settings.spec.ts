import { expect, test } from "./browser";
import { connectedAccount, mockDesktopHost, signedOut } from "./desktop-host";

test.describe("desktop settings", () => {
  test("Settings sits at the bottom of the sidebar and changes the schedule and start at login", async ({ page }) => {
    const mock = await mockDesktopHost(page);
    await page.goto("/");
    await expect(page.locator(".sidebar nav button")).toHaveCount(3);
    await expect(page.locator(".sidebar nav").getByRole("button", { name: "Chat", exact: true })).toBeVisible();
    await page.locator(".sidebar-end").getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await expect(page).toHaveURL(/#settings$/);
    await expect(page.getByText("Version 0.9.0-invented.")).toBeVisible();

    await expect(page.getByRole("radio", { name: "Once a day" })).toBeChecked();
    await page.getByRole("radio", { name: "Every 6 hours" }).check();
    await expect(page.getByText("Next sync in 6 hours.")).toBeVisible();
    await page.getByRole("radio", { name: "Off" }).check();
    await expect(page.getByText("Automatic sync is off.")).toBeVisible();
    await expect(page.getByRole("radio", { name: "Off" })).toBeChecked();
    expect(mock.sent("PUT", "/api/sync/schedule").map((item) => item.body)).toEqual([{ kind: "interval", hours: 6 }, { kind: "off" }]);

    const startAtLogin = page.getByRole("checkbox", { name: /Start Saldo when I sign in to Windows/ });
    await expect(startAtLogin).not.toBeChecked();
    await startAtLogin.check();
    await expect(startAtLogin).toBeChecked();
    expect(mock.sent("PUT", "/api/settings/start-at-login").map((item) => item.body)).toEqual([{ on: true }]);

    // The choice survives leaving the page and coming back.
    await page.getByRole("button", { name: "Spending", exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(startAtLogin).toBeChecked();

    // The box settles on what the system reports, even when that is not what was asked.
    mock.on["PUT /api/settings/start-at-login"] = () => ({ json: { startAtLogin: true } });
    // A click, not uncheck(): the box ends up checked again, and uncheck() fails unless it catches it unchecked in between.
    await startAtLogin.click();
    await expect.poll(() => mock.sent("PUT", "/api/settings/start-at-login").map((item) => item.body)).toEqual([{ on: true }, { on: false }]);
    await expect(startAtLogin).toBeChecked();
  });

  test("hides start at login when the system cannot do it, and chat when the host has no assistant", async ({ page }) => {
    await mockDesktopHost(page, { startAtLogin: null, assistant: false });
    await page.goto("/#settings");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await expect(page.getByRole("heading", { name: "Automatic sync" })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: /Start Saldo/ })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "ChatGPT account" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Chat", exact: true })).toHaveCount(0);
    await page.goto("/#chat");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
  });

  test("editing the Pluggy keys keeps the stored Client ID and secret when their fields are left empty", async ({ page }) => {
    const mock = await mockDesktopHost(page);
    await page.goto("/#settings");
    await expect(page.getByText("Client ID ending in a1b2")).toBeVisible();
    await expect(page.getByText("invented-item-1")).toBeVisible();
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByText("Pluggy accepted the stored keys and can reach 1 bank connection.")).toBeVisible();
    expect(mock.sent("POST", "/api/settings/pluggy/test")[0].body).toEqual({});

    await page.getByRole("button", { name: "Change keys or Item IDs" }).click();
    const clientId = page.getByLabel("Client ID");
    await expect(clientId).toHaveValue("");
    await expect(clientId).toHaveAttribute("placeholder", "Stored Client ID kept");
    await expect(page.getByText("The stored Client ID ends in a1b2. Leave this empty to keep it.")).toBeVisible();
    const secret = page.getByLabel("Client Secret", { exact: true });
    await expect(secret).toHaveValue("");
    await expect(secret).toHaveAttribute("placeholder", "Stored secret kept");
    await expect(page.getByText("Saldo never shows the stored secret. Leave this empty to keep it.")).toBeVisible();
    await expect(page.getByLabel("Item IDs")).toHaveValue("invented-item-1");

    await page.getByLabel("Item IDs").fill("invented-item-1\ninvented-item-2");
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByText("It works. Pluggy accepted the keys and can reach 2 bank connections.")).toBeVisible();
    expect(mock.sent("POST", "/api/settings/pluggy/test")[1].body).toEqual({ itemIds: ["invented-item-1", "invented-item-2"] });

    // Only the Item IDs changed, so nothing else has to be pasted again.
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Saved. The next sync uses these keys and Item IDs.")).toBeVisible();
    await expect(page.getByText("invented-item-2")).toBeVisible();
    await expect(page.getByText("Client ID ending in a1b2")).toBeVisible();
    expect(mock.sent("PUT", "/api/settings/pluggy").map((item) => item.body)).toEqual([{ itemIds: ["invented-item-1", "invented-item-2"] }]);
  });

  test("removes the stored keys after a confirmation and stays on Settings, not syncing, with the data still visible", async ({ page }) => {
    const mock = await mockDesktopHost(page);
    await page.goto("/#settings");
    await page.getByRole("button", { name: "Remove these keys" }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("Saldo will stop syncing, including the automatic sync, until you add keys again. What it has already downloaded stays on this computer.");
    // Keeping them changes nothing.
    await confirm.getByRole("button", { name: "Keep the keys" }).click();
    await expect(confirm).toHaveCount(0);
    expect(mock.sent("DELETE", "/api/settings/pluggy")).toHaveLength(0);

    await page.getByRole("button", { name: "Remove these keys" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove keys" }).click();
    await expect(page.getByText("The keys were removed. Saldo has stopped syncing; what it already downloaded is still here.")).toBeVisible();
    expect(mock.sent("DELETE", "/api/settings/pluggy")).toHaveLength(1);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await expect(page.getByText("No keys stored yet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove these keys" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Test connection" })).toBeDisabled();
    // The top bar and the schedule say it too, and the rest of the app is still there.
    const indicator = page.locator(".sync-indicator");
    await expect(indicator).toContainText("Not syncing, no keys. Updated");
    await expect(indicator.getByRole("button", { name: "Sync now" })).toBeDisabled();
    await expect(page.getByText("Nothing is synced until you add your keys")).toBeVisible();
    await page.getByRole("button", { name: "Spending", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    await expect(page.locator(".sync-banner")).toHaveCount(0);

    // Pasting new keys needs the Client ID and secret again, and turns syncing back on.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Add keys" }).click();
    await expect(page.getByLabel("Client ID")).not.toHaveAttribute("placeholder", "Stored Client ID kept");
    await page.getByLabel("Client ID").fill("invented-client-id");
    await page.getByLabel("Client Secret", { exact: true }).fill("invented-secret");
    await page.getByLabel("Item IDs").fill("invented-item-9");
    await page.getByRole("button", { name: "Save keys" }).click();
    await expect(page.getByText("Saved. The next sync uses these keys and Item IDs.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove these keys" })).toBeVisible();
    await expect(page.locator(".sync-indicator").getByRole("button", { name: "Sync now" })).toBeEnabled();
  });

  test("after the keys are removed, the next launch opens the dashboard, not first-run setup", async ({ page }) => {
    await mockDesktopHost(page);
    await page.goto("/#settings");
    await page.getByRole("button", { name: "Remove these keys" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove keys" }).click();
    await expect(page.getByText("No keys stored yet")).toBeVisible();
    await page.goto("/#plan");
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await expect(page.getByRole("heading", { name: "Welcome to Saldo" })).toHaveCount(0);
    await expect(page.locator(".sync-indicator")).toContainText("Not syncing, no keys. Updated");
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Connect ChatGPT to start chatting" })).toBeVisible();
  });

  test("says so when the keys could not be removed", async ({ page, allowFailure }) => {
    allowFailure("DELETE /api/settings/pluggy", 500);
    const mock = await mockDesktopHost(page, { on: { "DELETE /api/settings/pluggy": () => ({ status: 500, json: { error: "disk is full" } }) } });
    await page.goto("/#settings");
    await page.getByRole("button", { name: "Remove these keys" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove keys" }).click();
    await expect(page.getByText("The keys could not be removed: disk is full. Try again.")).toBeVisible();
    await expect(page.getByText("Client ID ending in a1b2")).toBeVisible();
    expect(mock.sent("DELETE", "/api/settings/pluggy")).toHaveLength(1);
  });

  test("connects ChatGPT, chooses a model and disconnects", async ({ page }) => {
    let polls = 0;
    const mock = await mockDesktopHost(page, { on: {
      // The browser sign-in finishes on the second check after it starts.
      "GET /api/assistant": (_, host) => {
        if (host.account.busy && ++polls >= 2) host.account = connectedAccount({ message: "Connected to ChatGPT." });
        return { json: host.account };
      },
    } });
    await page.goto("/#settings");
    await expect(page.getByText("Chat uses your own ChatGPT Plus or Pro plan. Continuing opens your browser")).toBeVisible();

    await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
    await expect(page.getByText("Finish signing in in your browser.")).toBeVisible();
    // The waiting message is said once, by the page, not again as the account's note.
    await expect(page.getByText("Finish signing in in your browser.", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel sign-in" }).click();
    await expect(page.getByRole("button", { name: "Continue with ChatGPT" })).toBeVisible();

    polls = 0;
    await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
    await expect(page.getByText("Finish signing in in your browser.")).toBeVisible();
    await expect(page.getByText("Signed in as someone@example.test.")).toBeVisible();
    await expect(page.getByText("Connected to ChatGPT.", { exact: true })).toBeVisible();
    expect(mock.sent("POST", "/api/assistant/connect")).toHaveLength(2);
    expect(mock.sent("POST", "/api/assistant/cancel-connect")).toHaveLength(1);

    const model = page.getByLabel("Model");
    await expect(model).toHaveValue("invented-model-a");
    await model.selectOption({ label: "Invented Model B" });
    await expect(model).toHaveValue("invented-model-b");
    expect(mock.sent("POST", "/api/assistant/model").map((item) => item.body)).toEqual([{ id: "invented-model-b" }]);

    await page.getByRole("button", { name: "Disconnect ChatGPT" }).click();
    await expect(page.getByRole("button", { name: "Continue with ChatGPT" })).toBeVisible();
    await expect(page.getByText("Disconnected from ChatGPT.")).toBeVisible();
    expect(mock.sent("POST", "/api/assistant/disconnect")).toHaveLength(1);
  });

  test("a sign-in that cannot be used can still be disconnected, to switch to another account", async ({ page }) => {
    const held = "Saldo still holds a ChatGPT sign-in on this computer. To use another ChatGPT account, disconnect it first.";
    const notes = [
      "You are signed in, but ChatGPT plan use was not allowed. Continue with ChatGPT again and allow it to ask questions.",
      "Your ChatGPT sign-in has ended. Continue with ChatGPT to reconnect.",
      "That is a different ChatGPT account. Disconnect first to switch accounts.",
      null,
    ];
    for (const note of notes) {
      const mock = await mockDesktopHost(page, { account: signedOut({ message: note, canDisconnect: true }) });
      await page.goto("/#settings");
      await page.reload();
      const section = page.locator(".assistant-state");
      await expect(section.getByRole("button", { name: "Continue with ChatGPT" })).toBeVisible();
      await expect(section).toContainText(held);
      await section.getByRole("button", { name: "Disconnect ChatGPT" }).click();
      await expect(page.getByText("Disconnected from ChatGPT.")).toBeVisible();
      expect(mock.sent("POST", "/api/assistant/disconnect")).toHaveLength(1);
      // Nothing is held any more, so only Continue is on offer.
      await expect(section.getByRole("button", { name: "Disconnect ChatGPT" })).toHaveCount(0);
      await expect(section).not.toContainText(held);
      await page.getByRole("button", { name: "Continue with ChatGPT" }).click();
      await expect(page.getByText("Finish signing in in your browser.")).toBeVisible();
      await page.unrouteAll({ behavior: "wait" });
    }
  });

  test("offers no Disconnect when Saldo holds no ChatGPT sign-in, or when the host does not say it does", async ({ page }) => {
    for (const account of [signedOut(), signedOut({ message: "Sign-in timed out. Try again." }), signedOut({ canDisconnect: undefined })]) {
      await mockDesktopHost(page, { account });
      await page.goto("/#settings");
      await page.reload();
      const section = page.locator(".assistant-state");
      await expect(section.getByRole("button", { name: "Continue with ChatGPT" })).toBeVisible();
      await expect(section.getByRole("button", { name: "Disconnect ChatGPT" })).toHaveCount(0);
      await expect(section).not.toContainText("Saldo still holds a ChatGPT sign-in");
      await page.unrouteAll({ behavior: "wait" });
    }
  });
});
