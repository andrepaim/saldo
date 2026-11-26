import { expect, test } from "@playwright/test";
import { seeded } from "./fixture.mjs";

test.describe("plan vs actual", () => {
  test("shows a completed month as final rather than projected", async ({ page }) => {
    await page.goto("/#plan");
    await page.getByRole("button", { name: "Previous month" }).click();

    await expect(page.getByText("Final month balance")).toBeVisible();
    await expect(page.getByText("Household plan and final observed actuals")).toBeVisible();
    await expect(page.getByText("Projected month-end balance")).toHaveCount(0);
    await expect(page.locator(".plan-chart-card .recharts-line-curve")).toHaveCount(1);
  });

  test("creates and revises a recurring monthly plan item", async ({ page }) => {
    await page.goto("/#plan");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await expect(page.getByText("Projected month-end balance")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Household commitments" })).toBeVisible();

    await page.getByRole("button", { name: "+ Add plan item" }).click();
    await page.getByLabel("Name").fill("Test utility commitment");
    await page.getByLabel("Amount").fill("180");
    await page.getByLabel("Match category").fill("Utilities");
    await page.getByRole("button", { name: "Save plan item" }).click();
    await expect(page.getByRole("button", { name: /Test utility commitment/ })).toBeVisible();

    await page.getByRole("button", { name: "+ Add plan item" }).click();
    await page.getByLabel("Name").fill("Test monthly buffer");
    await page.getByLabel("Amount").fill("200");
    await page.getByLabel("Behavior").selectOption("reserve");
    await page.getByLabel("Budget category").fill("Monthly buffer");
    await page.getByRole("button", { name: "Save plan item" }).click();

    const reviewGroup = page.locator("details.flexible-group").filter({ has: page.locator("summary", { hasText: "Other services & review" }) });
    await reviewGroup.locator(":scope > summary").click();
    const row = reviewGroup.locator("details.category-drilldown > summary").filter({ hasText: "Monthly buffer" });
    await expect(row).toBeVisible();
    await row.click();
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Amount").fill("250");
    await page.getByLabel("Apply change").selectOption("future");
    await page.getByRole("button", { name: "Save plan item" }).click();
    await expect(page.locator("summary").filter({ hasText: "Monthly buffer" })).toContainText("R$250.00");
  });

  test("assigns an unplanned expense to a project", async ({ page }) => {
    await page.goto("/#plan");
    await page.getByRole("button", { name: "+ Project item" }).click();
    await page.getByLabel("Name").fill("Kitchen renovation project");
    await page.getByRole("button", { name: "Save plan item" }).click();

    const household = page.locator("details.flexible-group").filter({ has: page.locator("summary", { hasText: "Shopping & household" }) });
    await household.locator(":scope > summary").click();
    const housing = household.locator("details.category-drilldown").filter({ has: page.locator("summary", { hasText: "Housing" }) });
    await housing.locator(":scope > summary").click();
    await expect(housing.getByLabel("Housing subtotal")).toContainText("1 transaction");
    await expect(housing.getByLabel("Housing subtotal")).toContainText("R$1,150.00");
    const transaction = housing.locator(".matched-list > div").filter({ hasText: seeded.planProjectExpense.description });
    await transaction.locator("details.project-picker > summary").click();
    await transaction.getByRole("button", { name: `Assign ${seeded.planProjectExpense.description} to Kitchen renovation project` }).click();

    await expect(page.getByRole("button", { name: /^Kitchen renovation project fixed/ })).toContainText("R$1,150.00");
    await expect(page.locator("summary").filter({ hasText: "Housing" })).toHaveCount(0);
    await expect(page.getByText("Tracked separately and excluded from the monthly balance")).toBeVisible();
  });
});
