import { expect, test } from "@playwright/test";
import { seeded } from "./fixture.mjs";

// The dashboard no longer surfaces the audit trail — corrections are reviewed and
// reversed through the CLI — so these cover the drawer that writes them and check
// the batch landed by reading the API the CLI uses.
test.describe("corrections", () => {
  test("creates a canonical category and records an auditable batch", async ({ page }) => {
    await page.goto("/#activity");
    await page.getByRole("row", { name: new RegExp(seeded.uncategorized.description) }).click();

    const category = page.getByLabel("Category");
    await category.fill("Groceries");
    await page.getByRole("button", { name: /Create “Groceries”/ }).click();
    await page.getByRole("button", { name: "Save correction" }).click();

    await expect(page.getByRole("row", { name: new RegExp(seeded.uncategorized.description) })).toContainText("Groceries");

    const batches = await (await page.request.get("/api/change-batches?status=applied")).json();
    const batch = batches.find((row: { title: string }) => row.title === "Edit transaction txn");
    expect(batch).toMatchObject({ status: "applied", changeCount: 1 });

    // Leave the fixture as we found it.
    // The browser steps above go through the dashboard's own client, which adds
    // the request marker; this direct call has to add it itself.
    const undone = await page.request.post(`/api/change-batches/${batch.id}/undo`, { headers: { "X-Saldo-Request": "1" } });
    expect(await undone.json()).toMatchObject({ status: "undone" });
    await page.reload();
    await expect(page.getByRole("row", { name: new RegExp(seeded.uncategorized.description) })).toContainText("Uncategorized");
  });

  test("resets a corrected transaction back to its imported values", async ({ page }) => {
    await page.goto("/#activity");
    await page.getByPlaceholder("Search merchant, description, or category").fill("Cloud Backup");
    await page.locator("table tbody tr").first().click();

    const drawer = page.locator(".drawer");
    await drawer.getByLabel("Category").fill("Shopping");
    await drawer.getByRole("button", { name: "Save correction" }).click();
    await expect(page.locator("table tbody tr").first()).toContainText("Shopping");

    await page.locator("table tbody tr").first().click();
    await drawer.getByRole("button", { name: "Reset to imported values" }).click();
    await expect(page.locator("table tbody tr").first()).toContainText("Subscriptions");
  });
});
