import { expect, test } from "@playwright/test";
import { seeded } from "./fixture.mjs";

test.describe("cards", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/#cards");
    await expect(page.locator(".card-tile").first()).toBeVisible();
  });

  test.describe("all cards", () => {
    test("opens on every card together", async ({ page }) => {
      await expect(page.locator(".card-tile.all-cards")).toHaveClass(/active/);
      await expect(page.locator(".card-tile.all-cards")).toContainText("1 card together");
      // Five seeded purchases totalling R$ 1.809,70; the card payment and future instalments stay out.
      const spending = page.locator(".metric", { hasText: "Card spending (period)" });
      await expect(spending).toContainText("R$1,810");
      await expect(spending).toContainText("5 purchases");
      // Three seeded statements: R$ 1.840,50 + R$ 2.210,25 + R$ 2.400,00.
      await expect(page.locator(".metric", { hasText: "Statements due (period)" })).toContainText("R$6,451");
      await expect(page.locator(".metric", { hasText: "Revolving & late charges" })).toContainText("None in this period");
      await expect(page.locator(".metric", { hasText: "Purchases abroad" })).toContainText("All in BRL");
    });

    test("renders every analysis panel", async ({ page }) => {
      for (const title of ["Monthly spend by card", "Spending by category", "Top merchants", "Fees & interest", "Statements", "By card", "By physical card", "Recurring charges"]) {
        await expect(page.getByRole("heading", { name: title, level: 2, exact: true })).toBeVisible();
      }
      await expect(page.locator(".card", { hasText: "Top merchants" })).toContainText(seeded.cardMerchant);
      await expect(page.locator(".card").filter({ has: page.getByRole("heading", { name: "By card", exact: true }) })).toContainText(seeded.accounts.card);
      await expect(page.locator(".card").filter({ has: page.getByRole("heading", { name: "Statements", exact: true }) }).locator(".bar-list-row")).toHaveCount(3);
      await expect(page.locator(".card", { hasText: "By physical card" })).toContainText("Number not reported");
      await expect(page.getByRole("heading", { name: "Spending abroad", level: 2 })).toHaveCount(0);
    });

    test("drills from a category into Activity scoped to the cards", async ({ page }) => {
      const slice = page.locator(".card", { hasText: "Spending by category" }).locator(".legend-list button").first();
      const name = (await slice.getAttribute("title"))!.replace(/^View | transactions$/g, "");
      await slice.click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
      await expect(page.locator(".multiselect .ms-trigger", { hasText: seeded.accounts.card })).toBeVisible();
      await expect(page.locator(".multiselect .ms-trigger", { hasText: name })).toBeVisible();
    });
  });

  test.describe("one card", () => {
    test.beforeEach(async ({ page }) => {
      await page.locator(".card-tile", { hasText: seeded.accounts.card }).click();
      await expect(page.locator(".metric", { hasText: "Spending (period)" })).toBeVisible();
    });

    test("shows the card tile with its limit and utilization", async ({ page }) => {
      const tile = page.locator(".card-tile", { hasText: seeded.accounts.card });
      await expect(tile).toHaveClass(/active/);
      await expect(tile).toContainText("Visa · Platinum");
      await expect(tile).toContainText("15,000");
      await expect(tile.locator(".card-util")).toBeVisible();
    });

    test("reports period spending metrics for the selected card", async ({ page }) => {
      for (const label of ["Spending (period)", "Avg purchase", "Current balance", "Available limit"]) {
        await expect(page.locator(".metric", { hasText: label })).toBeVisible();
      }
      // Five seeded purchases totalling R$ 1.809,70.
      await expect(page.locator(".metric", { hasText: "Spending (period)" })).toContainText("5 purchases");
      await expect(page.locator(".metric", { hasText: "Available limit" })).toContainText("12,600");
    });

    test("renders every analysis panel", async ({ page }) => {
      for (const title of ["Spending by category", "Utilization", "Monthly spend", "Installment commitments", "Statement history", "Top merchants"]) {
        await expect(page.getByRole("heading", { name: title, level: 2 })).toBeVisible();
      }
      await expect(page.locator(".card", { hasText: "Top merchants" })).toContainText(seeded.cardMerchant);
      await expect(page.locator(".card", { hasText: "Statement history" }).locator(".bar-list-row")).toHaveCount(3);
    });

    test("shows the installment plan still scheduled ahead", async ({ page }) => {
      const panel = page.locator(".card", { hasText: "Installment commitments" });
      await expect(panel).toContainText("Flight Booking");
      await expect(panel).toContainText("scheduled ahead");
    });

    test("drills from a card category into Activity scoped to that card", async ({ page }) => {
      const slice = page.locator(".card", { hasText: "Spending by category" }).locator(".legend-list button").first();
      const name = (await slice.getAttribute("title"))!.replace(/^View | transactions$/g, "");
      await slice.click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
      await expect(page.locator(".multiselect .ms-trigger", { hasText: seeded.accounts.card })).toBeVisible();
      await expect(page.locator(".multiselect .ms-trigger", { hasText: name })).toBeVisible();
    });
  });
});
