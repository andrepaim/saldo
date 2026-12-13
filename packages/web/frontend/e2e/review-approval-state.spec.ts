import { expect, test, type Page, type Route } from "./browser";

// Every API endpoint is intercepted. These cases exercise client state only and
// never submit approvals, corrections, or requests to a real Saldo database.
type Submission = { requestKey: string; action: string; futurePattern?: boolean; confirmedFields?: string[];
  decision?: { classification: string; category: string; excludeFromSpending: boolean; projectId: string | null; note?: string } };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function proposal(id: string, description: string, options: { requiresCorrection?: boolean; stale?: boolean } = {}) {
  return { id, transactionId: `mock-transaction-${id}`, version: 1, inputFingerprint: `mock-fingerprint-${id}`,
    providerVersion: "mock-local:1", status: "pending", createdAt: "2026-08-12T12:00:00Z", stale: options.stale ?? false, projects: [],
    features: { description, amount: 25, currency: "BRL", date: "2026-08-12T12:00:00Z", accountId: "mock-account",
      accountType: "BANK", transactionType: "DEBIT", rail: null, category: "Groceries", classification: "expense",
      excludeFromSpending: false, planningMonth: "2026-08", projectId: null, hasOverride: false },
    decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null,
      reason: "Synthetic reviewed merchant example.", evidence: [], warnings: [], knowledgeIds: [],
      confidence: { kind: "heuristic", score: null }, requiresCorrection: options.requiresCorrection ?? false } };
}
type Proposal = ReturnType<typeof proposal>;
function receipt(item: Proposal, submission: Submission) {
  return { id: `mock-review-${item.id}`, proposalId: item.id, action: submission.action, status: "applied", createdAt: "2026-08-13T12:00:00Z",
    description: item.features.description, decision: submission.decision ?? { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null },
    ...(submission.confirmedFields ? { confirmedFields: submission.confirmedFields } : {}) };
}
type Receipt = ReturnType<typeof receipt>;
function fixture(proposals: Proposal[], working = false, history: Receipt[] = []) {
  return { proposals, history, categories: [{ name: "Groceries" }, { name: "Shopping" }], knowledge: [],
    provider: { id: "mock-local", version: "1", readiness: { mode: "local_evidence", calibrationState: "uncalibrated", externalEnrichment: false } },
    jobs: working ? [{ id: "mock-running-job", status: "running" }] : [],
    pagination: { page: 1, pageSize: 200, total: proposals.length, totalPages: proposals.length ? 1 : 0 },
    scope: { dateBasis: "posting_date", month: null, from: "2026-01-01", to: "2026-12-31", totalTransactions: proposals.length + history.length,
      eligibleTransactions: proposals.length + history.length, excludedForecast: 0, excludedProtectedOverrides: 0, needsPreparation: 0,
      unplannedCount: 0, conflictCount: 0, unplannedEligible: 0, conflictEligible: 0, pending: proposals.length, reviewed: history.length,
      queued: 0, running: working ? 1 : 0, failed: 0, planExists: false } };
}
async function intercept(page: Page, handlers: {
  read: (route: Route) => Promise<void>;
  write?: (route: Route, submission: Submission) => Promise<void>;
}) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/meta") return route.fulfill({ json: { lastSyncedAt: "2026-08-20", itemCount: 0 } });
    if (url.pathname === "/api/classification/review" && route.request().method() === "GET") return handlers.read(route);
    if (/^\/api\/classification\/proposals\/[^/]+\/review$/.test(url.pathname) && route.request().method() === "POST" && handlers.write) {
      return handlers.write(route, route.request().postDataJSON() as Submission);
    }
    return route.fulfill({ status: 404, json: { error: "Unexpected API endpoint in synthetic browser fixture" } });
  });
}

test.describe("review approval availability and saving state", () => {
  test("idle requires-correction approval explains its disabled state without a loading cursor", async ({ page }) => {
    const item = proposal("first", "Synthetic first purchase", { requiresCorrection: true });
    let submissions = 0;
    await intercept(page, { read: (route) => route.fulfill({ json: fixture([item]) }),
      write: async (route) => { submissions++; await route.fulfill({ json: {} }); } });
    await page.goto("/#review");
    const button = page.locator(".review-actions").getByRole("button", { name: "Approve", exact: true });
    await expect(button).toBeDisabled();
    await button.hover();
    await expect(button).not.toHaveCSS("cursor", "wait");
    await expect(button).not.toHaveCSS("cursor", "progress");
    await expect(button).not.toHaveAttribute("aria-busy", "true");
    const explanation = page.locator(".review-action-help");
    await expect(explanation).toBeVisible();
    await expect(explanation).toContainText("Choose Correct");
    await expect(button).toHaveAttribute("aria-describedby", /review-action-help/);
    expect(submissions).toBe(0);
  });

  test("defensively removes a stale proposal from Up next", async ({ page }) => {
    const item = proposal("stale", "Synthetic stale purchase", { stale: true });
    const response = fixture([item]);
    response.pagination.total = 0;
    response.scope.pending = 0;
    response.scope.needsPreparation = 1;
    await intercept(page, { read: (route) => route.fulfill({ json: response }) });
    await page.goto("/#review");
    await expect(page.getByRole("complementary", { name: "Waiting transactions" })).toHaveCount(0);
    await expect(page.getByText("Synthetic stale purchase")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "More transactions need preparation." })).toBeVisible();
  });

  test("shows progress only during an actual approval and retries a failed request with its existing key", async ({ page, allowFailure }) => {
    allowFailure("POST /api/classification/proposals/first/review", 503);
    const first = proposal("first", "Synthetic first purchase"), next = proposal("next", "Synthetic next purchase");
    const firstResponse = deferred(), retryResponse = deferred();
    const submissions: Submission[] = [];
    let saved: Receipt | null = null;
    await intercept(page, {
      read: (route) => route.fulfill({ json: fixture(saved ? [next] : [first, next], false, saved ? [saved] : []) }),
      write: async (route, submission) => {
        submissions.push(submission);
        if (submissions.length === 1) {
          await firstResponse.promise;
          await route.fulfill({ status: 503, json: { error: "Synthetic save failed; retry the review." } });
        } else {
          await retryResponse.promise;
          saved = receipt(first, submission);
          await route.fulfill({ json: saved });
        }
      },
    });
    try {
      await page.goto("/#review");
      await page.getByLabel("Remember this pattern for future suggestions", { exact: true }).check();
      const primary = page.locator(".review-actions .primary");
      await primary.click();
      await expect.poll(() => submissions.length).toBe(1);
      await expect(primary).toHaveAttribute("aria-busy", "true");
      await expect(primary).toHaveText(/Approving|Saving/);
      await primary.hover();
      await expect(primary).toHaveCSS("cursor", "progress");
      firstResponse.resolve();
      await expect(page.getByRole("alert")).toContainText("Synthetic save failed");
      await expect(primary).toHaveText("Approve");
      await expect(primary).toBeEnabled();
      await expect(primary).not.toHaveAttribute("aria-busy", "true");
      await primary.hover();
      await expect(primary).toHaveCSS("cursor", "pointer");
      await expect(page.getByLabel("Remember this pattern for future suggestions", { exact: true })).toBeChecked();
      await primary.click();
      await expect.poll(() => submissions.length).toBe(2);
      expect(submissions[1]).toEqual(submissions[0]);
      expect(submissions[1].requestKey).toBeTruthy();
      retryResponse.resolve();
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
      await expect(page.locator(".review-actions .primary")).toHaveText("Approve");
      await expect(page.locator(".review-actions .primary")).toBeEnabled();
      await expect(page.locator(".review-actions [aria-busy='true']")).toHaveCount(0);
      await expect(page.locator(".review-history")).toContainText("Synthetic first purchase");
      expect(submissions).toHaveLength(2);
    } finally { firstResponse.resolve(); retryResponse.resolve(); }
  });

  test("a timed-out correction stops saving, keeps its draft and key, and retries without a second mocked commit", async ({ page, allowFailure }) => {
    allowFailure("POST /api/classification/proposals/first/review", "net::ERR_ABORTED");
    await page.clock.install();
    const first = proposal("first", "Synthetic first purchase", { requiresCorrection: true }), next = proposal("next", "Synthetic next purchase");
    const releaseHung = deferred();
    const submissions: Submission[] = [];
    const commits = new Map<string, Receipt>();
    let acknowledged = false;
    await intercept(page, {
      read: (route) => route.fulfill({ json: fixture(acknowledged ? [next] : [first, next], false, acknowledged ? Array.from(commits.values()) : []) }),
      write: async (route, submission) => {
        submissions.push(submission);
        if (!commits.has(submission.requestKey)) commits.set(submission.requestKey, receipt(first, submission));
        if (submissions.length === 1) {
          await releaseHung.promise;
          // The caller timed out and aborted. A late response is deliberately
          // harmless; the retry receives the same stored receipt by key.
          try { await route.fulfill({ json: commits.get(submission.requestKey) }); } catch { /* aborted request */ }
        } else {
          acknowledged = true;
          await route.fulfill({ json: commits.get(submission.requestKey) });
        }
      },
    });
    try {
      await page.goto("/#review");
      await page.locator(".review-actions").getByRole("button", { name: "Correct", exact: true }).click();
      await page.getByRole("button", { name: "Choose another...", exact: true }).click();
      await page.getByRole("combobox", { name: "Search categories", exact: true }).fill("Shopping");
      await page.getByRole("listbox", { name: "Categories", exact: true }).getByRole("option", { name: "Shopping", exact: true }).click();
      await page.getByRole("textbox", { name: "Note (optional)", exact: true }).fill("Keep this synthetic correction draft.");
      await page.getByLabel("Remember this pattern for future suggestions", { exact: true }).check();
      const primary = page.locator(".review-actions .primary");
      await primary.click();
      await expect.poll(() => submissions.length).toBe(1);
      await expect(primary).toHaveAttribute("aria-busy", "true");
      await expect(primary).toHaveText(/Saving correction/);
      await page.clock.fastForward(15_001);
      await expect(page.getByRole("alert")).toContainText(/timed out|timeout|took too long/i);
      await expect(primary).toHaveText("Save correction");
      await expect(primary).toBeEnabled();
      await expect(primary).not.toHaveAttribute("aria-busy", "true");
      await primary.hover();
      await expect(primary).toHaveCSS("cursor", "pointer");
      await expect(page.locator(".category-picker-selection strong")).toHaveText("Shopping");
      await expect(page.getByRole("textbox", { name: "Note (optional)", exact: true })).toHaveValue("Keep this synthetic correction draft.");
      await expect(page.getByLabel("Remember this pattern for future suggestions", { exact: true })).toBeChecked();
      await primary.click();
      await expect.poll(() => submissions.length).toBe(2);
      expect(submissions[1]).toEqual(submissions[0]);
      expect(commits.size).toBe(1);
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
      await expect(page.locator(".review-actions [aria-busy='true']")).toHaveCount(0);
      expect(commits.size).toBe(1);
    } finally { releaseHung.resolve(); }
  });

  test("a request-key setup failure releases the approval lock before a clean retry", async ({ page }) => {
    const first = proposal("first", "Synthetic first purchase"), next = proposal("next", "Synthetic next purchase");
    let writes = 0;
    let saved: Receipt | null = null;
    await intercept(page, {
      read: (route) => route.fulfill({ json: fixture(saved ? [next] : [first, next], false, saved ? [saved] : []) }),
      write: async (route, submission) => {
        writes++;
        saved = receipt(first, submission);
        await route.fulfill({ json: saved });
      },
    });
    await page.goto("/#review");
    await expect(page.locator(".review-card h2")).toHaveText("Synthetic first purchase");
    await page.evaluate(() => {
      const original = crypto.randomUUID.bind(crypto);
      Object.defineProperty(crypto, "randomUUID", { configurable: true, value: () => {
        // Restore before throwing so the next human retry can create its key.
        Object.defineProperty(crypto, "randomUUID", { configurable: true, value: original });
        throw new Error("Synthetic key failure");
      } });
    });
    const primary = page.locator(".review-actions .primary");
    await primary.click();
    await expect(page.getByRole("alert")).toContainText("Synthetic key failure");
    expect(writes).toBe(0);
    await expect(primary).toHaveText("Approve");
    await expect(primary).toBeEnabled();
    await expect(primary).not.toHaveAttribute("aria-busy", "true");
    await primary.hover();
    await expect(primary).toHaveCSS("cursor", "pointer");
    await primary.click();
    await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
    expect(writes).toBe(1);
    await expect(page.locator(".review-actions [aria-busy='true']")).toHaveCount(0);
  });

  test("an acknowledged approval survives failed refreshes without repeating its POST", async ({ page, allowFailure }) => {
    const first = proposal("first", "Synthetic first purchase"), next = proposal("next", "Synthetic next purchase");
    allowFailure("GET /api/classification/review", 503, 2);
    const manualRefreshResponse = deferred();
    let reads = 0, writes = 0;
    await intercept(page, {
      read: async (route) => {
        reads++;
        if (reads === 1) return route.fulfill({ json: fixture([first, next]) });
        if (reads === 2) return route.fulfill({ status: 503, json: { error: "Synthetic acknowledged-save refresh failed." } });
        await manualRefreshResponse.promise;
        await route.fulfill({ status: 503, json: { error: "Synthetic explicit refresh failed." } });
      },
      write: async (route, submission) => {
        writes++;
        await route.fulfill({ json: receipt(first, submission) });
      },
    });
    try {
      await page.goto("/#review");
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic first purchase");
      await page.locator(".review-actions").getByRole("button", { name: "Approve", exact: true }).click();
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
      const alert = page.getByRole("alert");
      await expect(alert).toContainText("Saved; refresh failed");
      await expect(page.locator(".review-history")).toContainText("Synthetic first purchase");
      await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
      expect(writes).toBe(1);

      const refresh = alert.getByRole("button", { name: "Refresh", exact: true });
      await expect(refresh).toBeEnabled();
      await refresh.click();
      await expect.poll(() => reads).toBe(3);
      const refreshing = alert.getByRole("button", { name: "Refreshing...", exact: true });
      await expect(refreshing).toBeVisible();
      await expect(refreshing).toBeDisabled();
      await expect(refreshing).toHaveAttribute("aria-busy", "true");
      await refreshing.hover();
      await expect(refreshing).toHaveCSS("cursor", "progress");
      await expect(alert).toContainText("Saved; refresh failed");
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
      manualRefreshResponse.resolve();
      await expect(alert).toContainText("Synthetic explicit refresh failed");
      await expect(alert.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
      await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
      await expect(page.locator(".review-actions .primary")).toBeEnabled();
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
      await expect(page.locator(".review-history")).toContainText("Synthetic first purchase");
      expect(writes).toBe(1);
      expect(reads).toBe(3);
    } finally { manualRefreshResponse.resolve(); }
  });

  test("a polling response started before approval cannot replace the in-flight card or the acknowledged next card", async ({ page }) => {
    await page.clock.install();
    const first = proposal("first", "Synthetic first purchase"), next = proposal("next", "Synthetic next purchase");
    const pollResponse = deferred(), approvalResponse = deferred();
    let reads = 0, writes = 0, pollStarted = false;
    let saved: Receipt | null = null;
    await intercept(page, {
      read: async (route) => {
        reads++;
        if (reads === 2) {
          pollStarted = true;
          await pollResponse.promise;
          const changed = { ...first, stale: true, inputFingerprint: "late-obsolete-poll-fingerprint" };
          await route.fulfill({ json: fixture([next, changed], true) });
        } else await route.fulfill({ json: fixture(saved ? [next] : [first, next], !saved, saved ? [saved] : []) });
      },
      write: async (route, submission) => {
        writes++;
        await approvalResponse.promise;
        saved = receipt(first, submission);
        await route.fulfill({ json: saved });
      },
    });
    try {
      await page.goto("/#review");
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic first purchase");
      await page.clock.fastForward(1_001);
      await expect.poll(() => pollStarted).toBe(true);
      await page.locator(".review-actions").getByRole("button", { name: "Approve", exact: true }).click();
      await expect.poll(() => writes).toBe(1);
      await expect(page.locator(".review-actions .primary")).toHaveAttribute("aria-busy", "true");
      pollResponse.resolve();
      await page.clock.runFor(50);
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic first purchase");
      await expect(page.locator(".review-card")).not.toContainText("This transaction or its context changed");
      await expect(page.locator(".review-actions .primary")).toHaveAttribute("aria-busy", "true");
      approvalResponse.resolve();
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
      await page.clock.fastForward(1_001);
      await expect(page.locator(".review-card h2")).toHaveText("Synthetic next purchase");
      await expect(page.locator(".review-actions [aria-busy='true']")).toHaveCount(0);
      expect(writes).toBe(1);
    } finally { pollResponse.resolve(); approvalResponse.resolve(); }
  });
});
