import { expect, test } from "@playwright/test";
import { seeded } from "./fixture.mjs";

const rows = ".table-wrap table tbody tr";
// Filter bar order: accounts, movements, categories, rails.
const filter = (page: import("@playwright/test").Page, index: number) => page.locator(".filterbar .multiselect").nth(index);

test.describe("activity", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/#activity");
    await expect(page.locator(rows).first()).toBeVisible();
  });

  test("lists movements newest first with the total count", async ({ page }) => {
    await expect(page.locator(".card", { hasText: "Transactions" })).toContainText("movements found");
    await expect(page.locator(rows)).toHaveCount(50);
    await expect(page.locator("th", { hasText: "Date" })).toHaveAttribute("aria-sort", "descending");
  });

  test("filters by free-text search", async ({ page }) => {
    await page.getByPlaceholder("Search merchant, description, or category").fill("Sunrise");
    await expect(page.locator(rows)).toHaveCount(1);
    await expect(page.locator(rows).first()).toContainText("Sunrise Bakery");
  });

  test("filters by movement type through the multi-select", async ({ page }) => {
    const movements = filter(page, 1);
    await movements.locator(".ms-trigger").click();
    await page.getByRole("listbox", { name: "movements" }).getByText("Income", { exact: true }).click();
    await expect(page.locator(rows).first()).toContainText("Salary Payment");
    for (const kind of await page.locator(`${rows} .kind`).all()) await expect(kind).toHaveText("income");
    // Clearing restores the unfiltered list.
    await movements.getByRole("button", { name: "Clear selection" }).click();
    await expect(page.locator(rows)).toHaveCount(50);
  });

  test("filters by account", async ({ page }) => {
    await filter(page, 0).locator(".ms-trigger").click();
    await page.getByRole("listbox", { name: "accounts" }).getByText(seeded.accounts.card, { exact: true }).click();
    await page.keyboard.press("Escape");
    // Wait for the filtered fetch to land, or .all() snapshots the previous page.
    const accountCells = page.locator(`${rows} td:nth-child(4)`);
    await expect(accountCells.first()).toHaveText(seeded.accounts.card);
    await expect(accountCells).not.toHaveCount(50);
    for (const cell of await accountCells.all()) await expect(cell).toHaveText(seeded.accounts.card);
  });

  test("sorts by a column and reverses on a second click", async ({ page }) => {
    const amount = page.locator("th", { hasText: "Amount" });
    const topAmount = page.locator(`${rows} td.amount`).first();
    // Largest and smallest seeded movements: the 9,000 salary and a 5.00 filler.
    await amount.click();
    await expect(amount).toHaveAttribute("aria-sort", "descending");
    await expect(topAmount).toHaveText("+R$9,000.00");
    await amount.click();
    await expect(amount).toHaveAttribute("aria-sort", "ascending");
    await expect(topAmount).toHaveText("−R$5.00");
  });

  test("pages through results", async ({ page }) => {
    const pagination = page.locator(".pagination").first();
    await expect(pagination).toContainText("Showing 1–50");
    await expect(pagination.getByRole("button", { name: "← Previous" })).toBeDisabled();
    const firstRow = await page.locator(rows).first().innerText();
    await pagination.getByRole("button", { name: "Next →" }).click();
    await expect(pagination).toContainText("Showing 51–");
    await expect(page.locator(rows).first()).not.toHaveText(firstRow);
    await pagination.getByRole("button", { name: "← Previous" }).click();
    await expect(pagination).toContainText("Showing 1–50");
  });

  test("reports an empty result set rather than a stale table", async ({ page }) => {
    await page.getByPlaceholder("Search merchant, description, or category").fill("nothing-matches-this");
    await expect(page.getByText("No transactions match these filters.")).toBeVisible();
    await expect(page.locator(rows)).toHaveCount(0);
  });

  test("opens a transaction drawer with its detail", async ({ page }) => {
    await page.getByPlaceholder("Search merchant, description, or category").fill("Metro Transit");
    await expect(page.locator(rows)).toHaveCount(1);
    await page.locator(rows).first().click();
    const drawer = page.locator(".drawer");
    await expect(drawer.getByRole("heading", { name: "Metro Transit" })).toBeVisible();
    await expect(drawer).toContainText("Checking");
    await expect(drawer.getByLabel("Classification")).toHaveValue("expense");
    await expect(drawer.getByLabel("Category")).toHaveValue("Transport");
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toHaveCount(0);
  });
});
