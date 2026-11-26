import { expect, test, type Page } from "@playwright/test";

// All API requests are intercepted. Names, transactions, usage and review
// receipts below are invented; no real database or model is called.
const canonicalCategories = ["Café", "Casa", "Groceries", "Saúde", "Shopping", "Transport"];
type Submission = { requestKey: string; action: string; decision?: { category: string; note?: string } };
function proposal(id: string, description: string) {
  return { id, transactionId: `synthetic-${id}`, version: 1, inputFingerprint: `synthetic-fingerprint-${id}`,
    providerVersion: "synthetic-local:1", status: "pending", createdAt: "2026-08-12T12:00:00Z", stale: false, projects: [],
    features: { description, amount: 25, currency: "BRL", date: "2026-08-12T12:00:00Z", accountId: "synthetic-bank",
      accountType: "BANK", transactionType: "DEBIT", rail: null, category: "Shopping", classification: "expense",
      excludeFromSpending: false, planningMonth: "2026-08", projectId: null, hasOverride: false },
    decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null,
      reason: "One actual synthetic provider suggestion.", evidence: [], warnings: [], knowledgeIds: [],
      confidence: { kind: "heuristic", score: null }, requiresCorrection: true } };
}
type Proposal = ReturnType<typeof proposal>;
function fixture(proposals: Proposal[], working = false, choices = { recent: ["Saúde", "Unknown usage value"], frequent: ["Casa", "Unknown usage value"] }) {
  return { proposals, categories: canonicalCategories.map((name) => ({ name })), categoryChoices: choices,
    provider: { id: "synthetic-local", version: "1", readiness: { mode: "local_evidence", calibrationState: "uncalibrated", externalEnrichment: false } },
    history: [], knowledge: [], jobs: working ? [{ id: "synthetic-running", status: "running" }] : [],
    pagination: { page: 1, pageSize: 200, total: proposals.length, totalPages: proposals.length ? 1 : 0 },
    scope: { dateBasis: "posting_date", month: null, from: "2026-01-01", to: "2026-12-31", totalTransactions: proposals.length,
      eligibleTransactions: proposals.length, excludedForecast: 0, excludedProtectedOverrides: 0, needsPreparation: 0,
      unplannedCount: 0, conflictCount: 0, unplannedEligible: 0, conflictEligible: 0, pending: proposals.length, reviewed: 0,
      queued: 0, running: working ? 1 : 0, failed: 0, planExists: false } };
}
async function mockReview(page: Page, options: {
  read?: () => ReturnType<typeof fixture>;
  write?: (submission: Submission) => void;
} = {}) {
  const item = proposal("first", "Synthetic category picker purchase");
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/meta") return route.fulfill({ json: { lastSyncedAt: "2026-08-20", itemCount: 0 } });
    if (url.pathname === "/api/classification/review" && route.request().method() === "GET") {
      return route.fulfill({ json: options.read ? options.read() : fixture([item]) });
    }
    if (/^\/api\/classification\/proposals\/[^/]+\/review$/.test(url.pathname) && route.request().method() === "POST") {
      const submission = route.request().postDataJSON() as Submission;
      options.write?.(submission);
      return route.fulfill({ json: { id: "synthetic-review", proposalId: "first", action: submission.action,
        status: "applied", description: item.features.description, createdAt: "2026-08-13T12:00:00Z", decision: submission.decision } });
    }
    return route.fulfill({ status: 404, json: { error: "Unexpected API request in synthetic picker fixture" } });
  });
  await page.goto("/#review");
  await expect(page.locator(".review-card h2")).toHaveText(item.features.description);
  await page.locator(".review-actions").getByRole("button", { name: "Correct", exact: true }).click();
}
function trigger(page: Page) { return page.getByRole("button", { name: "Choose another...", exact: true }); }
function search(page: Page) { return page.getByRole("combobox", { name: "Search categories", exact: true }); }
function list(page: Page) { return page.getByRole("listbox", { name: "Categories", exact: true }); }
function selected(page: Page) { return page.locator(".category-picker-selection strong"); }

test.describe("category picker in transaction correction", () => {
  test("labels genuine category sources and only saves after explicit confirmation", async ({ page }, testInfo) => {
    const submissions: Submission[] = [];
    await mockReview(page, { write: (submission) => { submissions.push(submission); } });
    await expect(selected(page)).toContainText("Groceries");
    const suggested = page.getByRole("group", { name: "Suggested categories", exact: true });
    await expect(suggested.getByRole("button")).toHaveCount(1);
    await expect(suggested.getByRole("button", { name: "Groceries", exact: true })).toBeVisible();
    await expect(suggested).toContainText("From this transaction's classification suggestion.");
    await expect(page.getByRole("group", { name: "Current category", exact: true }).getByRole("button", { name: "Shopping", exact: true })).toBeVisible();
    await expect(page.getByRole("group", { name: "Recent categories", exact: true }).getByRole("button", { name: "Saúde", exact: true })).toBeVisible();
    await expect(page.getByRole("group", { name: "Frequently used categories", exact: true }).getByRole("button", { name: "Casa", exact: true })).toBeVisible();
    await expect(page.getByRole("group", { name: "Frequently used categories", exact: true })).toContainText("shortcuts rather than predictions");
    await expect(page.getByRole("button", { name: "Unknown usage value", exact: true })).toHaveCount(0);
    await expect(page.getByRole("tree")).toHaveCount(0);
    await page.locator(".category-picker").screenshot({ path: testInfo.outputPath("category-picker-desktop.png") });
    await page.getByRole("group", { name: "Recent categories", exact: true }).getByRole("button", { name: "Saúde", exact: true }).click();
    await expect(selected(page)).toContainText("Saúde");
    expect(submissions).toEqual([]);
    await page.getByRole("textbox", { name: "Note (optional)", exact: true }).fill("Synthetic explicit choice.");
    await page.locator(".review-actions").getByRole("button", { name: "Save correction", exact: true }).click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0]).toMatchObject({ action: "correct", decision: { category: "Saúde", note: "Synthetic explicit choice." } });
  });

  test("searches without case or accents and chooses the canonical value with arrows and Enter", async ({ page }) => {
    let submissions = 0;
    await mockReview(page, { write: () => { submissions++; } });
    await trigger(page).click();
    await expect(search(page)).toBeFocused();
    await search(page).fill("SAUDE");
    await expect(list(page).getByRole("option")).toHaveCount(1);
    await expect(list(page).getByRole("option", { name: "Saúde", exact: true })).toBeVisible();
    await expect(selected(page)).toContainText("Groceries");
    await search(page).press("ArrowDown");
    await search(page).press("ArrowUp");
    await search(page).press("Enter");
    await expect(list(page)).toHaveCount(0);
    await expect(selected(page)).toContainText("Saúde");
    expect(submissions).toBe(0);
    await trigger(page).click();
    await search(page).fill("cAfE");
    await expect(list(page).getByRole("option", { name: "Café", exact: true })).toBeVisible();
    await list(page).getByRole("option", { name: "Café", exact: true }).click();
    await expect(selected(page)).toContainText("Café");
    expect(submissions).toBe(0);
  });

  test("Escape restores the trigger and Tab leaves the picker without selecting or submitting", async ({ page }) => {
    let submissions = 0;
    await mockReview(page, { write: () => { submissions++; } });
    await trigger(page).click();
    await search(page).fill("Transport");
    await search(page).press("Escape");
    await expect(list(page)).toHaveCount(0);
    await expect(trigger(page)).toBeFocused();
    await expect(selected(page)).toContainText("Groceries");
    await trigger(page).click();
    await search(page).press("Tab");
    await expect(list(page)).toHaveCount(0);
    await expect(page.getByLabel("Project", { exact: true })).toBeFocused();
    await expect(selected(page)).toContainText("Groceries");
    expect(submissions).toBe(0);
  });

  test("Tab skips a large scrollable result panel without selecting or submitting", async ({ page }) => {
    let submissions = 0;
    const item = proposal("first", "Synthetic category picker purchase");
    await mockReview(page, { read: () => ({ ...fixture([item]), categories: canonicalCategories.concat(Array.from({ length: 60 }, (_, index) => "Extra category " + index)).map((name) => ({ name })) }), write: () => { submissions++; } });
    await trigger(page).click();
    await expect(list(page).getByRole("option")).toHaveCount(66);
    expect(await list(page).evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await search(page).press("Tab");
    await expect(list(page)).toHaveCount(0);
    await expect(page.getByLabel("Project", { exact: true })).toBeFocused();
    await expect(selected(page)).toContainText("Groceries");
    expect(submissions).toBe(0);
  });

  test("empty search lists existing categories and unmatched text cannot create or save one", async ({ page }) => {
    let submissions = 0;
    await mockReview(page, { write: () => { submissions++; } });
    await trigger(page).click();
    await search(page).fill("");
    await expect(list(page).getByRole("option")).toHaveCount(canonicalCategories.length);
    await search(page).fill("A category that does not exist");
    await expect(list(page).getByRole("option")).toHaveCount(0);
    await expect(page.getByText("No existing categories match. Try another search.", { exact: true })).toBeVisible();
    await search(page).press("Enter");
    await expect(selected(page)).toContainText("Groceries");
    await expect(page.getByRole("button", { name: /create.*category/i })).toHaveCount(0);
    expect(submissions).toBe(0);
    await search(page).fill("");
    for (const category of canonicalCategories) await expect(list(page).getByRole("option", { name: category, exact: true })).toBeVisible();
    await expect(list(page).getByRole("option")).toHaveCount(canonicalCategories.length);
  });

  test("keeps the chosen category and note when background polling reorders proposals", async ({ page }) => {
    await page.clock.install();
    const first = proposal("first", "Synthetic category picker purchase"), next = proposal("next", "Synthetic next purchase");
    let phase = 0, observedPhase = -1, submissions = 0;
    await mockReview(page, {
      read: () => { observedPhase = phase; return fixture(phase ? [next, first] : [first, next], true); },
      write: () => { submissions++; },
    });
    await trigger(page).click();
    await search(page).fill("Transport");
    await list(page).getByRole("option", { name: "Transport", exact: true }).click();
    const note = page.getByRole("textbox", { name: "Note (optional)", exact: true });
    await note.fill("Keep this synthetic picker draft.");
    phase = 1;
    await page.clock.fastForward(1_001);
    await expect.poll(() => observedPhase).toBe(1);
    await expect(page.locator(".review-card h2")).toHaveText("Synthetic category picker purchase");
    await expect(selected(page)).toContainText("Transport");
    await expect(note).toHaveValue("Keep this synthetic picker draft.");
    await expect(page.locator(".review-actions").getByRole("button", { name: "Save correction", exact: true })).toBeEnabled();
    expect(submissions).toBe(0);
  });

  test.describe("mobile touch selection", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
    test("keeps the open picker and category touch targets within the viewport", async ({ page }, testInfo) => {
      let submissions = 0;
      await mockReview(page, { write: () => { submissions++; } });
      await trigger(page).tap();
      await search(page).fill("SAUDE");
      const option = list(page).getByRole("option", { name: "Saúde", exact: true });
      await expect(option).toBeVisible();
      const bounds = await option.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
      const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
      expect(width.scroll).toBeLessThanOrEqual(width.inner);
      await page.locator(".category-picker").screenshot({ path: testInfo.outputPath("category-picker-mobile.png") });
      await option.tap();
      await expect(selected(page)).toContainText("Saúde");
      await expect(list(page)).toHaveCount(0);
      expect(submissions).toBe(0);
    });
  });
});
