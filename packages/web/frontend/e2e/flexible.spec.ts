import { expect, test } from "@playwright/test";
import { daysAgo } from "./fixture.mjs";

test.describe("flexible spending explorer", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/#flexible");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Flexible spending");
    await expect(page.locator(".explorer-nav-group").first()).toBeVisible();
  });

  test("shows pace, composition, transactions, and reconciliation for the whole month", async ({ page }) => {
    for (const label of ["Flexible plan", "Actual", "Forecast", "Remaining now"]) {
      await expect(page.locator(".metric", { hasText: label })).toBeVisible();
    }
    await expect(page.getByRole("heading", { name: /Spending pace/, level: 2 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Budget groups", level: 2 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Where it goes", level: 2 })).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Transactions/, level: 2 })).toBeVisible();
    await expect(page.getByText("Reconciled to Plan")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Payment methods", level: 3 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Accounts and cards", level: 3 })).toBeVisible();
  });

  test("drills group then category in place without leaving the page", async ({ page }) => {
    const firstGroup = page.locator(".explorer-nav-group").first();
    const groupName = (await firstGroup.locator("strong").first().textContent())!;
    await firstGroup.click();
    await expect(page.locator(".flex-breadcrumb button.active")).toHaveText(groupName);
    const firstCategory = page.locator(".explorer-subnav button").first();
    const categoryName = (await firstCategory.locator("span").first().textContent())!;
    await firstCategory.click();
    // Still on Flexible spending, now scoped to the category.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Flexible spending");
    await expect(page.locator(".flex-breadcrumb button.active")).toHaveText(categoryName);
    await expect(page.getByRole("heading", { name: new RegExp(`Transactions · ${categoryName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), level: 2 })).toBeVisible();
  });

  test("opens a transaction in the correction drawer inline", async ({ page }) => {
    await page.locator(".explorer-table tbody tr").first().click();
    await expect(page.locator(".drawer")).toBeVisible();
    await expect(page.locator(".drawer .eyebrow")).toHaveText("TRANSACTION DETAIL");
    await page.locator(".drawer-close").click();
    await expect(page.locator(".drawer")).toHaveCount(0);
  });

  test("shares the selected month with Plan", async ({ page }) => {
    await page.getByRole("button", { name: "Plan", exact: true }).click();
    const previousMonth = new Date(`${daysAgo(0).slice(0, 7)}-01T12:00:00Z`);
    previousMonth.setUTCMonth(previousMonth.getUTCMonth() - 1);
    const monthLabel = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(previousMonth);
    await page.getByRole("button", { name: "Previous month" }).click();
    await expect(page.locator(".month-switcher strong")).toHaveText(monthLabel);
    await page.getByRole("button", { name: "Flexible spending", exact: true }).click();
    await expect(page.locator(".month-switcher strong")).toHaveText(monthLabel);
  });
});
