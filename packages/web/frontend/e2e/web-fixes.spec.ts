import { expect, test, type Page } from "./browser";
import { daysAgo, seeded } from "./fixture.mjs";

const MARK = { "X-Saldo-Request": "1" };
const currentMonth = () => daysAgo(0).slice(0, 7);

async function createPlanLine(page: Page, body: Record<string, unknown>) {
  const response = await page.request.post("/api/plan/lines", { headers: MARK, data: { month: currentMonth(), ...body } });
  expect(response.ok()).toBe(true);
  return (await response.json()).id as string;
}

// Every spec shares one database, so a cleanup that fails has to fail the test
// rather than leak into later specs; when the body has already failed, its error
// stays the one reported and the cleanup failure is only noted beside it, so
// nothing here may throw: the response body read is guarded too, because it
// rejects once the request context is gone.
async function cleaningUp(page: Page, path: string, body: () => Promise<void>) {
  let passed = false;
  try { await body(); passed = true; } finally {
    const response = await page.request.delete(path, { headers: MARK }).catch((error: Error) => error);
    const problem = response instanceof Error ? response.message : response.ok() ? null : `HTTP ${response.status()} ${await response.text().catch(() => "(body unreadable)")}`;
    // biome-ignore lint/correctness/noUnsafeFinally: passed means the body returned normally, so this throw replaces no error
    if (problem && passed) throw new Error(`cleanup DELETE ${path} failed: ${problem}`);
    if (problem) test.info().annotations.push({ type: "cleanup failed", description: `DELETE ${path}: ${problem}` });
  }
}

test.describe("plan editor keeps every rule (B16)", () => {
  test("editing an item preserves its additional rules and its cadence", async ({ page }) => {
    const month = Number(currentMonth().slice(5));
    const id = await createPlanLine(page, {
      name: "Invented annual insurance", amount: 600, direction: "expense", scope: "household", mode: "fixed",
      dueDay: 10, cadence: "annual", cadenceMonths: [month], budgetCategory: null, recurring: true,
      matchRules: [{ category: "Utilities" }, { description: "Invented Insurer" }, { category: "Housing", description: "Invented Broker" }],
    });
    await cleaningUp(page, `/api/plan/lines/${id}?propagation=future`, async () => {
      await page.goto("/#plan");
      await page.getByRole("button", { name: /Invented annual insurance/ }).click();
      await page.getByRole("button", { name: "Edit item" }).click();
      await page.getByLabel("Amount").fill("650");
      await page.getByRole("button", { name: "Save plan item" }).click();
      await expect(page.locator(".drawer")).toHaveCount(0);

      const plan = await (await page.request.get(`/api/plan?month=${currentMonth()}`)).json();
      const line = [...plan.lines, ...(plan.namedItems ?? [])].find((item: { id: string }) => item.id === id);
      expect(line.currentAmount).toBe(650);
      expect(line.matchRules).toEqual([{ category: "Utilities" }, { description: "Invented Insurer" }, { category: "Housing", description: "Invented Broker" }]);
      expect(line.cadence).toBe("annual");
      expect(line.cadenceMonths).toEqual([month]);
    });
  });

  test("the editor shows, edits and removes each rule", async ({ page }) => {
    const id = await createPlanLine(page, {
      name: "Invented two-rule item", amount: 90, direction: "expense", scope: "household", mode: "fixed",
      dueDay: null, budgetCategory: null, recurring: true,
      matchRules: [{ category: "Utilities" }, { description: "Invented Supplier" }],
    });
    await cleaningUp(page, `/api/plan/lines/${id}?propagation=future`, async () => {
      await page.goto("/#plan");
      await page.getByRole("button", { name: /Invented two-rule item/ }).click();
      await page.getByRole("button", { name: "Edit item" }).click();
      await expect(page.getByLabel("Description contains 2")).toHaveValue("Invented Supplier");
      await page.getByLabel("Description contains 2").fill("Another Invented Supplier");
      await page.getByRole("button", { name: "Add rule" }).click();
      await page.getByLabel("Match category 3").fill("Housing");
      await page.getByRole("button", { name: "Remove rule 1" }).click();
      await page.getByRole("button", { name: "Save plan item" }).click();
      await expect(page.locator(".drawer")).toHaveCount(0);

      const plan = await (await page.request.get(`/api/plan?month=${currentMonth()}`)).json();
      const line = [...plan.lines, ...(plan.namedItems ?? [])].find((item: { id: string }) => item.id === id);
      expect(line.matchRules).toEqual([{ description: "Another Invented Supplier" }, { category: "Housing" }]);
    });
  });
});

test.describe("drawer fixes (B17, B18)", () => {
  test("changing only the category keeps a deliberate exclusion", async ({ page }) => {
    const { id, description } = seeded.uncategorized;
    const excluded = await page.request.patch(`/api/transactions/${id}`, { headers: MARK, data: { excludeFromSpending: true } });
    expect(excluded.ok()).toBe(true);
    await cleaningUp(page, `/api/transactions/${id}/override`, async () => {
      await page.goto("/#activity");
      await page.getByPlaceholder("Search merchant, description, or category").fill(description);
      await page.locator("table tbody tr").first().click();
      await page.locator(".drawer").getByLabel("Category").fill("Shopping");
      await page.locator(".drawer").getByRole("button", { name: "Save correction" }).click();
      await expect(page.locator(".drawer")).toHaveCount(0);

      const after = await (await page.request.get(`/api/transactions/${id}`)).json();
      expect(after.category).toBe("Shopping");
      expect(after.excludeFromSpending).toBeTruthy();
    });
  });

  test("a transaction opened from Flexible spending offers the reset when it has an override", async ({ page }) => {
    await page.goto("/#flexible");
    await expect(page.locator(".explorer-table tbody tr").first()).toBeVisible();
    const description = (await page.locator(".explorer-table tbody tr").first().locator("td strong").first().textContent())!;
    const found = await (await page.request.get(`/api/activity?search=${encodeURIComponent(description)}&classification=expense&limit=5`)).json();
    const target = found.rows.find((row: { description: string }) => row.description === description);
    const overridden = await page.request.patch(`/api/transactions/${target.id}`, { headers: MARK, data: { category: "Shopping" } });
    expect(overridden.ok()).toBe(true);
    await cleaningUp(page, `/api/transactions/${target.id}/override`, async () => {
      await page.reload();
      await page.locator(".explorer-table tbody tr").filter({ hasText: description }).first().click();
      await expect(page.locator(".drawer")).toBeVisible();
      await expect(page.getByRole("button", { name: "Reset to imported values" })).toBeVisible();
    });
  });
});

test.describe("loading and error states (B19)", () => {
  test("ordinary navigation to Activity does not reuse an earlier drill-down", async ({ page }) => {
    await page.goto("/#flexible");
    await page.locator(".bar-list-btn").first().click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
    await expect(page.getByPlaceholder("Search merchant, description, or category")).not.toHaveValue("");

    // Activity has no sidebar button for now; its hash is the ordinary way there.
    await page.evaluate(() => { location.hash = "plan"; });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await page.evaluate(() => { location.hash = "activity"; });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
    await expect(page.getByPlaceholder("Search merchant, description, or category")).toHaveValue("");
  });

  test("Activity shows a failed load and can retry", async ({ page, allowFailure }) => {
    allowFailure("GET /api/activity", 500);
    let fail = true;
    await page.route("**/api/activity?*", async (route) => {
      if (fail) await route.fulfill({ status: 500, json: { error: "Invented outage" } });
      else await route.continue();
    });
    await page.goto("/#activity");
    await expect(page.getByText("Invented outage")).toBeVisible();
    fail = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("table tbody tr").first()).toBeVisible();
    await expect(page.getByText("Invented outage")).toHaveCount(0);
  });

  test("Activity ignores a slow response that was superseded", async ({ page }) => {
    await page.route("**/api/activity?*", async (route) => {
      if (new URL(route.request().url()).searchParams.get("search") === "Cloud") await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    await page.goto("/#activity");
    const search = page.getByPlaceholder("Search merchant, description, or category");
    await expect(page.locator("table tbody tr").first()).toBeVisible();
    await search.fill("Cloud");
    await page.waitForTimeout(400);
    await search.fill("");
    await expect(page.getByText(/movements found/)).toBeVisible();
    const total = await page.getByText(/movements found/).textContent();
    await page.waitForTimeout(2000);
    await expect(page.getByText(/movements found/)).toHaveText(total!);
    expect(Number(total!.replace(/\D/g, ""))).toBeGreaterThan(10);
  });

  test("Plan tells the user when excluding a transaction fails", async ({ page, allowFailure }) => {
    const month = currentMonth();
    const transaction = { id: "invented-1", date: `${month}-02`, description: "Invented Supplier", amount: 80, category: "Utilities", classification: "expense", account: "Checking", planMatch: "rule" };
    const line = {
      id: "invented-line", name: "Invented utilities", direction: "expense", scope: "household", mode: "fixed", baselineAmount: 80, currentAmount: 80,
      actual: 80, forecast: 80, variance: 0, dueDay: null, cadence: "monthly", cadenceMonths: [], matchRules: [{ category: "Utilities" }],
      sortOrder: 1, status: "on_track", matchedTransactions: [transaction],
    };
    await page.route("**/api/plan?*", (route) => route.fulfill({ json: {
      month, modelVersion: 2, asOf: `${month}-15`, status: "on_track",
      summary: { plannedIncome: 0, plannedExpenses: 80, plannedNet: -80, actualIncome: 0, actualExpenses: 80, actualNet: -80, forecastIncome: 0, forecastExpenses: 80, projectedNet: -80, cashProjectedNet: -80, unplannedAmount: 0, projectActual: 0, coverage: 100, conflictCount: 0 },
      lines: [line], namedItems: [line], projects: [], unplanned: [], conflicts: [], ignoredTransactions: [], chart: [], revisions: [],
    } }));
    allowFailure("POST /api/plan/ignored", 500);
    await page.route("**/api/plan/ignored", (route) => route.fulfill({ status: 500, json: { error: "Invented plan failure" } }));
    await page.goto("/#plan");
    await page.getByRole("button", { name: /Invented utilities/ }).click();
    await page.getByRole("button", { name: "Exclude" }).click();
    await expect(page.getByRole("alert")).toContainText("Invented plan failure");
  });
});
