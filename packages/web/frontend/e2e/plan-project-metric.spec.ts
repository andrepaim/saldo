import { expect, test } from "@playwright/test";

for (const closed of [false, true]) {
  test(`keeps project costs separate in ${closed ? "closed" : "open"} month metrics`, async ({ page }) => {
    await page.route("**/api/plan?*", async (route) => {
      const month = new URL(route.request().url()).searchParams.get("month")!;
      const next = new Date(`${month}-01T12:00:00Z`);
      next.setUTCMonth(next.getUTCMonth() + 1);
      const project = {
        id: "renovation-project", name: "Kitchen renovation project", direction: "expense", scope: "project",
        mode: "variable", baselineAmount: 0, currentAmount: 0, actual: 1800, forecast: 1800,
        variance: 1800, dueDay: null, cadence: "monthly", cadenceMonths: [], matchRules: [],
        sortOrder: 400, status: "unexpected", matchedTransactions: [],
      };
      await route.fulfill({ json: {
        month, modelVersion: 2, asOf: closed ? next.toISOString().slice(0, 10) : `${month}-07`, status: "at_risk",
        summary: {
          plannedIncome: 9000, plannedExpenses: 7400.6, plannedNet: 1599.4,
          actualIncome: 350.4, actualExpenses: 3100.75, actualNet: -2750.35,
          forecastIncome: 9350.4, forecastExpenses: 9900.75, projectedNet: -550.35,
          cashProjectedNet: -550.35, unplannedAmount: 2500.5, projectActual: 1800,
          coverage: 4, conflictCount: 0,
          recurringActualExpenses: 3100.75,
        },
        lines: [project], projects: [project], unplanned: [], conflicts: [],
        ignoredTransactions: [], chart: [], revisions: [],
      } });
    });
    await page.goto("/#plan");
    const expenseMetric = page.locator(".plan-metrics .metric").filter({ hasText: "Recurring expenses" });
    const projectMetric = page.locator(".plan-metrics .metric").filter({ hasText: "Projects paid" });
    const format = new Intl.NumberFormat("en-US", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
    await expect(expenseMetric.locator("small")).toContainText(format.format(3100.75));
    await expect(expenseMetric.locator("strong")).toHaveText(format.format(closed ? 3100.75 : 9900.75));
    await expect(projectMetric.locator("strong")).toHaveText(format.format(1800));
    await expect(page.getByText("Tracked separately and excluded from the monthly balance")).toBeVisible();
    await expect(page.locator(".plan-hero > div > strong")).toHaveText(format.format(closed ? -2750.35 : -550.35));
  });
}
