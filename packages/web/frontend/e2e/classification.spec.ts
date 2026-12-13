import { expect, test } from "./browser";
import { daysAgo } from "./fixture.mjs";

// UI-only learned-model fixtures. These routes never call a model, context
// provider, or production database; the real fixture workflow is tested below.
function learnedReviewFixture(calibrated: boolean) {
  const date = new Date().toISOString();
  const field = (label: string, rawScore: number, bound: number, threshold: number) => ({
    label, rawScore, calibratedLowerBound: calibrated ? bound : null,
    threshold: calibrated ? threshold : null, state: calibrated ? "calibrated" : "uncalibrated",
  });
  return {
    provider: { id: "mock-learned-local", version: "fixture-v1", readiness: {
      mode: "learned_local", modelVersion: "mock-model-v1", calibrationState: calibrated ? "calibrated" : "uncalibrated",
      dataKind: calibrated ? "reviewed" : "synthetic", externalEnrichment: !calibrated,
    } },
    categories: [{ name: "Uncategorized" }, { name: "Groceries" }], jobs: [], history: [], knowledge: [],
    proposals: [{ id: "mock-proposal", transactionId: "mock-transaction", version: 1, inputFingerprint: "mock-fingerprint",
      providerVersion: "mock-learned-local/fixture-v1", status: "pending", createdAt: date, stale: false, projects: [],
      features: { description: "Mocked market example", amount: 25, currency: "BRL", date, accountId: "mock-bank",
        accountType: "BANK", transactionType: "DEBIT", rail: "PIX", classification: "expense", category: "Uncategorized",
        excludeFromSpending: false, planningMonth: date.slice(0, 7), projectId: null, hasOverride: false },
      decision: { classification: "expense", category: "Groceries", excludeFromSpending: false, projectId: null,
        reason: "Mocked learned-model suggestion for UI verification.", evidence: [], warnings: [], knowledgeIds: [],
        confidence: { kind: calibrated ? "model_calibrated" : "model_uncalibrated", score: null }, requiresCorrection: !calibrated,
        model: { modelVersion: "mock-model-v1", algorithm: "mock-classifier", dataKind: calibrated ? "reviewed" : "synthetic",
          classification: field("expense", calibrated ? .96 : .94, .93, .9), category: field("Groceries", .91, .88, .85) },
        routing: { stage: calibrated ? "local_model" : "enriched_model", passes: calibrated ? 1 : 2,
          contextCalls: calibrated ? 0 : 1, externalCalls: 0, elapsedMs: 12, budgetExhausted: !calibrated,
          reason: calibrated ? "Reviewed model passed the configured routing cutoffs." : "Mocked context budget reached; human review remains required.",
          evidence: calibrated ? [] : [
            { id: "mock-local", source: "validated_local", providerVersion: "mock-context-v1", retrievedAt: date,
              summary: "Mocked approved local merchant context.", terms: ["market"] },
            { id: "mock-public", source: "public_merchant", providerVersion: "mock-cache-v1", retrievedAt: date,
              summary: "Offline public-source fixture supplied by the mocked cache.", terms: ["groceries"], url: "https://example.invalid/merchant" },
          ] },
      },
    }],
  };
}

function temporalReviewFixture(mode: "reliable" | "date_only") {
  const base = learnedReviewFixture(true);
  const reliable = mode === "reliable";
  const primaryDate = reliable ? "2026-02-16" : "2026-04-03";
  const temporal = {
    timeZone: "America/Sao_Paulo", primarySource: "purchase", primaryDate,
    purchase: { source: "purchase", sourceLabel: "Source-reported purchase", date: primaryDate,
      displayDate: reliable ? "16 Feb 2026" : "03 Apr 2026", weekday: reliable ? "Monday" : "Friday",
      time: reliable ? "20:30" : null, timeZone: reliable ? "America/Sao_Paulo" : null,
      precision: reliable ? "timestamp" : "date_only", availabilityLabel: reliable ? "Source-reported purchase timestamp, shown in Sao Paulo time."
        : "Source-reported purchase date only; purchase time unavailable." },
    posting: { source: "posting", sourceLabel: "Bank posting", date: reliable ? "2026-02-17" : "2026-04-04",
      displayDate: reliable ? "17 Feb 2026" : "04 Apr 2026", weekday: reliable ? "Tuesday" : "Saturday",
      time: reliable ? "00:10" : null, timeZone: reliable ? "America/Sao_Paulo" : null,
      precision: reliable ? "timestamp" : "timezone_missing", availabilityLabel: reliable ? "Bank posting timestamp; not necessarily the purchase or payment time."
        : "Bank posting date; timezone missing, so its hour is unavailable." },
    notes: ["Timing comes from source-reported metadata."],
    holiday: { date: primaryDate, reference: { country: "BR", state: "ZZ", municipality: "Vila Inventada", label: "Vila Inventada, ZZ, Brazil - home reference", locationAssumption: "home_reference" },
      status: reliable ? "optional_observance" : "calendar_observance", coverage: "partial",
      holidays: reliable ? [{ name: "Carnaval (synthetic fixture)", kind: "optional_observance", jurisdiction: "Vila Inventada",
        scope: "Municipal public administration only; not a national public holiday.",
        source: { title: "Mock municipal administrative calendar", url: "https://example.invalid/administrative-calendar", publisher: "Mock municipality", document: "Synthetic fixture document", verifiedAt: "2026-10-20" } }]
        : [{ name: "Court closure (synthetic fixture)", kind: "calendar_observance", jurisdiction: "Vila Inventada",
          scope: "Synthetic courts in Vila Inventada only; general municipal statutory status unverified.",
          source: { title: "Mock court calendar", url: "https://example.invalid/court-calendar", publisher: "Mock court", verifiedAt: "2026-10-20" } }],
      notes: ["This is a home-reference calendar, not transaction-location evidence."],
    },
  };
  return { ...base, proposals: base.proposals.map((proposal) => ({ ...proposal, features: { ...proposal.features, date: reliable ? "2026-02-17T03:10:00Z" : "2026-04-04T14:30:00" }, temporal })) };
}

function scopedReviewFixture({ page = 1, total = 245, needsPreparation = 0, month = null, empty = false }: {
  page?: number; total?: number; needsPreparation?: number; month?: string | null; empty?: boolean;
} = {}) {
  const base = learnedReviewFixture(false);
  const count = empty ? 0 : Math.max(0, Math.min(200, total - (page - 1) * 200));
  return { ...base,
    proposals: Array.from({ length: count }, (_, index) => {
      const number = (page - 1) * 200 + index + 1;
      return { ...base.proposals[0], id: "paged-proposal-" + number, transactionId: "paged-transaction-" + number,
        features: { ...base.proposals[0].features, description: "Paged review " + String(number).padStart(3, "0"), planningMonth: month ?? "2026-10" },
        planning: { unplanned: true, conflict: false },
      };
    }),
    pagination: { page, pageSize: 200, total, totalPages: Math.ceil(total / 200) },
    scope: { dateBasis: month ? "planning_month" : "posting_date", month, from: "2026-01-01", to: "2026-12-31",
      totalTransactions: total + needsPreparation + 9, eligibleTransactions: total + needsPreparation + 9,
      excludedForecast: 0, excludedProtectedOverrides: 0, needsPreparation, unplannedCount: total + needsPreparation,
      conflictCount: 0, unplannedEligible: total + needsPreparation, conflictEligible: 0,
      pending: total, reviewed: 9, queued: 0, running: 0, failed: 0, planExists: true },
  };
}

test.describe("classification review", () => {
  test("reviews ranked Jev alternatives without saving until explicit confirmation", async ({ page }) => {
    const base = learnedReviewFixture(false);
    let saved = false;
    const submissions: Array<Record<string, unknown>> = [];
    const jev = { model: "jev-1.13.0", status: "suggested", alternatives: [{ category: "Groceries", probability: .85 }, { category: "Restaurants", probability: .1 }, { category: "Shopping", probability: .05 }],
      needsReview: true, nativeConfidence: .8, economicTypeDisagrees: true, examplesUsed: 6 };
    await page.route("**/api/classification/review?**", (route) => route.fulfill({ json: { ...base,
      categories: [...base.categories, { name: "Restaurants" }, { name: "Shopping" }],
      provider: { id: "jev-review", version: "fixture", readiness: { mode: "jev_review", modelVersion: "jev-1.13.0", calibrationState: "uncalibrated", externalEnrichment: false } },
      proposals: saved ? [] : [{ ...base.proposals[0], decision: { ...base.proposals[0].decision, jev } }] } }));
    await page.route("**/api/classification/proposals/*/review", async (route) => {
      submissions.push(route.request().postDataJSON()); saved = true;
      await route.fulfill({ json: { id: "mock-reviewed", status: "applied", action: "correct" } });
    });
    await page.goto("/#review");
    await expect(page.getByLabel("Classification provider")).toContainText("Jev category suggestions");
    const card = page.locator(".review-card");
    await expect(card.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
    await card.getByRole("button", { name: "Review suggestion", exact: true }).click();
    await card.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(submissions).toHaveLength(0);
    const choices = page.getByRole("region", { name: "Jev category choices" });
    await expect(choices).toContainText("flags ambiguous evidence");
    await expect(choices.getByRole("button")).toHaveCount(3);
    await choices.getByRole("button", { name: "Restaurants", exact: true }).click();
    await expect(card.getByLabel("Classification", { exact: true })).toHaveValue("expense");
    await expect(card.locator(".category-picker-selection strong")).toHaveText("Restaurants");
    expect(submissions).toHaveLength(0);
    await card.getByRole("button", { name: "Save correction", exact: true }).click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0]).toMatchObject({ action: "correct", decision: { category: "Restaurants", classification: "expense", projectId: null, excludeFromSpending: false } });
  });

  test("keeps local evidence review usable when Jev is unavailable", async ({ page }) => {
    const base = learnedReviewFixture(false);
    const submissions: unknown[] = [];
    await page.route("**/api/classification/proposals/*/review", async (route) => {
      submissions.push(route.request().postDataJSON());
      await route.fulfill({ json: { id: "mock-reviewed", status: "applied", action: "correct" } });
    });
    await page.route("**/api/classification/review?**", (route) => route.fulfill({ json: { ...base,
      proposals: [{ ...base.proposals[0], decision: { ...base.proposals[0].decision,
        jev: { model: "jev-1.13.0", status: "unavailable", alternatives: [], needsReview: true, nativeConfidence: null, economicTypeDisagrees: false, examplesUsed: 0 } } }] } }));
    await page.goto("/#review");
    const card = page.locator(".review-card");
    await expect(card.getByText("Jev could not prepare a category suggestion. You can still review the local evidence.")).toBeVisible();
    await card.getByRole("button", { name: "Review local evidence", exact: true }).click();
    await expect(card.getByRole("button", { name: "Save correction", exact: true })).toBeEnabled();
    await expect(card.locator(".category-picker-selection strong")).toHaveText("Groceries");
    expect(submissions).toHaveLength(0);
    await card.getByRole("button", { name: "Save correction", exact: true }).click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0]).toMatchObject({ action: "correct", decision: { category: "Groceries" } });
  });

  test("pages beyond 200 prepared reviews and shows the total pending count", async ({ page }) => {
    await page.route("**/api/classification/review?**", (route) => {
      const requested = Number(new URL(route.request().url()).searchParams.get("page") ?? "1");
      return route.fulfill({ json: scopedReviewFixture({ page: requested }) });
    });
    await page.goto("/#review");
    await expect(page.locator(".review-queue button")).toHaveCount(200);
    await expect(page.locator(".review-statusline")).toContainText("245 waiting for review across all pages");
    await expect(page.getByRole("navigation", { name: "Review queue pages" })).toContainText("Showing 1-200 of 245");
    await page.getByRole("button", { name: "Next reviews", exact: true }).click();
    await expect(page.locator(".review-queue button")).toHaveCount(45);
    await expect(page.locator(".review-queue button").first()).toContainText("Paged review 201");
    await expect(page.getByRole("navigation", { name: "Review queue pages" })).toContainText("Page 2 of 2");
    await expect(page.getByRole("button", { name: "Next reviews", exact: true })).toBeDisabled();
    await expect(page.locator(".review-statusline")).toContainText("245 waiting for review across all pages");
    await page.getByRole("button", { name: "Previous reviews", exact: true }).click();
    await expect(page.locator(".review-queue button").first()).toContainText("Paged review 001");
  });

  test("aligns Review with the Plan month and sends that scope only after explicit preparation", async ({ page }) => {
    const requestedMonths: Array<string | null> = [];
    const preparations: Record<string, unknown>[] = [];
    await page.route("**/api/classification/review?**", (route) => {
      const month = new URL(route.request().url()).searchParams.get("month"); requestedMonths.push(month);
      return route.fulfill({ json: scopedReviewFixture({ total: 1, month }) });
    });
    await page.route("**/api/classification/jobs", async (route) => {
      preparations.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({ json: { queued: 0 } });
    });
    await page.goto("/#plan");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await page.evaluate(() => { location.hash = "review"; });
    const planMonth = daysAgo(0).slice(0, 7);
    await expect(page.getByLabel("Review planning month")).toHaveValue(planMonth);
    await expect(page.getByRole("region", { name: "Review scope", exact: true })).toContainText("Planning month: " + planMonth);
    await expect(page.getByLabel("From date")).toHaveCount(0);
    await expect.poll(() => requestedMonths[requestedMonths.length - 1]).toBe(planMonth);
    expect(preparations).toEqual([]);
    await page.getByRole("button", { name: "Find transactions", exact: true }).click();
    await expect.poll(() => preparations.length).toBe(1);
    expect(preparations[0]).toMatchObject({ month: planMonth, limit: 100 });
    await page.getByRole("button", { name: "Posting dates", exact: true }).click();
    await expect(page.getByLabel("From date")).toBeVisible();
    await expect.poll(() => requestedMonths[requestedMonths.length - 1]).toBeNull();
    await page.getByRole("button", { name: "Use plan month", exact: true }).click();
    await expect(page.getByLabel("Review planning month")).toHaveValue(planMonth);
    expect(preparations).toHaveLength(1);
  });

  test("shows eligible unprepared work instead of claiming the review queue is caught up", async ({ page }) => {
    let preparations = 0;
    await page.route("**/api/classification/review?**", (route) => route.fulfill({ json: scopedReviewFixture({ total: 0, needsPreparation: 121, empty: true }) }));
    await page.route("**/api/classification/jobs", async (route) => { preparations += 1; await route.fulfill({ json: { queued: 0 } }); });
    await page.goto("/#review");
    await expect(page.locator(".review-empty h2")).toHaveText("More transactions need preparation.");
    await expect(page.locator(".review-empty")).toContainText("121 eligible transactions still need a prepared or refreshed suggestion");
    const scope = page.getByRole("region", { name: "Review scope", exact: true });
    await expect(scope).toContainText("Need preparation or refresh");
    await expect(scope).toContainText("It does not mean its category is wrong.");
    await expect(page.getByText("You're caught up.", { exact: true })).toHaveCount(0);
    expect(preparations).toBe(0);
  });

  test("keeps an open correction when polling reorders the queue or changes its evidence", async ({ page }) => {
    let phase = 0;
    let observedPhase = -1;
    await page.route("**/api/classification/review?**", (route) => {
      observedPhase = phase;
      const fixture = scopedReviewFixture({ total: 2 });
      const original = fixture.proposals[0];
      const changed = phase === 2 ? { ...original, inputFingerprint: "changed-evidence" } : original;
      const reordered = phase ? [{ ...fixture.proposals[1], id: "newly-prepared", features: { ...fixture.proposals[1].features, description: "Newly prepared first" } }, changed] : fixture.proposals;
      return route.fulfill({ json: { ...fixture, proposals: reordered, jobs: [{ id: "mock-running", status: "running" }], scope: { ...fixture.scope, running: 1 } } });
    });
    await page.goto("/#review");
    const card = page.locator(".review-card");
    await expect(card.getByRole("heading", { level: 2 })).toHaveText("Paged review 001");
    await card.getByRole("button", { name: "Correct", exact: true }).click();
    const note = card.getByRole("textbox", { name: "Note (optional)", exact: true });
    await note.fill("Keep this unsaved correction.");
    phase = 1;
    await expect.poll(() => observedPhase).toBe(1);
    await expect(card.getByRole("heading", { level: 2 })).toHaveText("Paged review 001");
    await expect(note).toHaveValue("Keep this unsaved correction.");
    phase = 2;
    await expect.poll(() => observedPhase).toBe(2);
    await expect(card).toContainText("This transaction or its context changed.");
    await expect(note).toHaveValue("Keep this unsaved correction.");
    await expect(card.getByRole("button", { name: "Save correction", exact: true })).toBeDisabled();
  });

  test("distinguishes reliable purchase and posting hours and optional home-calendar observances", async ({ page }) => {
    await page.route("**/api/classification/review?**", (route) => route.fulfill({ json: temporalReviewFixture("reliable") }));
    await page.goto("/#review");
    const timing = page.getByRole("region", { name: "Transaction timing", exact: true });
    const purchase = timing.getByRole("group", { name: "Source-reported purchase", exact: true });
    const posting = timing.getByRole("group", { name: "Bank posting", exact: true });
    await expect(purchase).toContainText("Monday, 16 Feb 2026");
    await expect(purchase.locator(".transaction-time-hour")).toContainText("20:30");
    await expect(purchase.locator(".transaction-time-hour")).toContainText("S\u00e3o Paulo");
    await expect(posting).toContainText("Tuesday, 17 Feb 2026");
    await expect(posting.locator(".transaction-time-hour")).toContainText("00:10");
    await expect(posting).toContainText("not necessarily the purchase or payment time");
    await expect(page.locator(".review-card-top")).not.toContainText("17 Feb 2026");
    const calendar = timing.getByRole("region", { name: "Home-reference calendar", exact: true });
    await expect(calendar.locator(".transaction-holiday-status")).toContainText("Optional observance (ponto facultativo)");
    await expect(calendar).toContainText("Vila Inventada, ZZ, Brazil - home reference");
    await expect(calendar).toContainText("Municipal public administration only");
    await expect(calendar).toContainText("This home calendar does not establish where the transaction occurred.");
    await expect(calendar).toContainText("Partial calendar coverage");
    await timing.locator(".transaction-temporal-details > summary").click();
    await expect(timing.getByRole("link", { name: "Mock municipal administrative calendar", exact: true })).toHaveAttribute("href", "https://example.invalid/administrative-calendar");
    await expect(timing).toContainText("Source verified: 2026-10-20");
  });

  test("does not invent hours for date-only or timezone-unknown values and limits court-calendar claims", async ({ page }) => {
    await page.route("**/api/classification/review?**", (route) => route.fulfill({ json: temporalReviewFixture("date_only") }));
    await page.goto("/#review");
    const timing = page.getByRole("region", { name: "Transaction timing", exact: true });
    await expect(timing.getByRole("group", { name: "Source-reported purchase", exact: true })).toContainText("Friday, 03 Apr 2026");
    await expect(timing).toContainText("purchase time unavailable");
    await expect(timing.getByRole("group", { name: "Bank posting", exact: true })).toContainText("timezone missing, so its hour is unavailable");
    await expect(timing.locator(".transaction-time-hour")).toHaveCount(0);
    await expect(timing).not.toContainText("00:00");
    await expect(timing).not.toContainText("14:30");
    const calendar = timing.getByRole("region", { name: "Home-reference calendar", exact: true });
    await expect(calendar.locator(".transaction-holiday-status")).toContainText("Calendar observance (limited scope)");
    await expect(calendar).toContainText("Synthetic courts in Vila Inventada only; general municipal statutory status unverified.");
    await timing.locator(".transaction-temporal-details > summary").click();
    await expect(timing.getByRole("link", { name: "Mock court calendar", exact: true })).toHaveAttribute("href", "https://example.invalid/court-calendar");
  });

  test("labels mocked synthetic model scores and bounded context as development-only", async ({ page }) => {
    await page.route("**/api/classification/review?**", (route) => route.fulfill({ json: learnedReviewFixture(false) }));
    await page.goto("/#review");
    const readiness = page.getByLabel("Classification provider");
    await expect(readiness).toContainText("Locally learned model");
    await expect(readiness).toContainText("Development-only model trained on synthetic examples.");
    await expect(readiness).toContainText("Uncalibrated: model scores are not probabilities of correctness.");
    await expect(page.locator(".review-card").getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
    await expect(page.getByText("0.940", { exact: true })).not.toBeVisible();
    await page.locator(".review-provenance > summary").click();
    const model = page.getByRole("region", { name: "Model diagnostics" });
    await expect(model.getByText("Raw score (not probability of correctness)", { exact: true })).toHaveCount(2);
    await expect(model.getByText("0.940", { exact: true })).toBeVisible();
    await expect(model.getByText("Uncalibrated", { exact: true })).toHaveCount(2);
    const routing = page.getByRole("region", { name: "Routing diagnostics" });
    await expect(routing).toContainText("Context budget reached. No additional context was requested.");
    await expect(routing).toContainText("Earlier calibration does not establish accuracy for the enriched input.");
    await expect(routing).toContainText("Validated local context");
    await expect(routing).toContainText("Public merchant source");
    await expect(routing.getByRole("link", { name: "View public source" })).toHaveAttribute("href", "https://example.invalid/merchant");
    await expect(routing.locator("dl > div").filter({ has: page.locator("dt", { hasText: "External calls" }) })).toContainText("0");
  });

  test("distinguishes mocked reviewed calibration bounds from raw scores and cutoffs", async ({ page }) => {
    await page.route("**/api/classification/review?**", (route) => route.fulfill({ json: learnedReviewFixture(true) }));
    await page.goto("/#review");
    await expect(page.getByRole("region", { name: "Transaction timing", exact: true })).toContainText("Detailed source timing is unavailable. Time and timezone have not been inferred.");
    const readiness = page.getByLabel("Classification provider");
    await expect(readiness).toContainText("Learned from reviewed examples; each suggestion still needs approval.");
    await expect(readiness).toContainText("Held-out calibration available");
    await expect(readiness).toContainText("External enrichment disabled.");
    await expect(readiness).not.toContainText("Development-only");
    await page.locator(".review-provenance > summary").click();
    const model = page.getByRole("region", { name: "Model diagnostics" });
    await expect(model.getByText("Held-out group accuracy lower bound", { exact: true })).toHaveCount(2);
    await expect(model.getByText("93%", { exact: true })).toBeVisible();
    await expect(model.getByText("0.960", { exact: true })).toBeVisible();
    await expect(model.getByText("Raw-score routing cutoff", { exact: true })).toHaveCount(2);
    await expect(model.getByText("0.900", { exact: true })).toBeVisible();
    await expect(model).toContainText("not certainty about this transaction");
    await expect(page.locator(".review-card").getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
  });

  test("corrects an uncertain suggestion, remembers only by opt-in, and undoes the review", async ({ page }) => {
    await page.goto("/#review");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Transaction review");
    await page.getByRole("button", { name: "Find transactions", exact: true }).click();
    const merchant = page.locator(".review-queue button").filter({ hasText: "Corner Market" });
    await expect(merchant).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Find transactions", exact: true })).toBeEnabled({ timeout: 15_000 });
    await merchant.click();
    const card = page.locator(".review-card");
    await expect(card.getByRole("heading", { level: 2 })).toHaveText("Corner Market");
    await expect(card.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
    const future = card.getByLabel("Remember this pattern for future suggestions");
    await expect(future).not.toBeChecked();
    await card.getByRole("button", { name: "Correct", exact: true }).click();
    await expect(card.getByRole("combobox", { name: "Classification", exact: true })).toBeVisible();
    await card.getByRole("combobox", { name: "Classification", exact: true }).selectOption("expense");
    await card.getByRole("button", { name: "Choose another...", exact: true }).click();
    await card.getByRole("combobox", { name: "Search categories", exact: true }).fill("Shopping");
    await card.getByRole("listbox", { name: "Categories", exact: true }).getByRole("option", { name: "Shopping", exact: true }).click();
    await card.getByLabel("Project", { exact: true }).selectOption("");
    await future.check();
    await card.getByRole("button", { name: "Save correction", exact: true }).click();
    const history = page.locator(".review-history-row").filter({ hasText: "Corner Market" }).first();
    await expect(history).toContainText("Corrected");
    const corrected = await page.request.get("/api/transactions/txn");
    expect((await corrected.json()).category).toBe("Shopping");
    await history.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(history).toContainText("Undone");
    const restored = await page.request.get("/api/transactions/txn");
    expect((await restored.json()).category).toBe("Uncategorized");
  });

  test("supports narrow screens and skips without changing the transaction", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#review");
    const queue = page.locator(".review-queue button");
    if (await queue.count() === 0) await page.getByRole("button", { name: "Find transactions", exact: true }).click();
    await expect(queue.first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Find transactions", exact: true })).toBeEnabled({ timeout: 15_000 });
    await queue.first().click();
    const card = page.locator(".review-card");
    const description = await card.getByRole("heading", { level: 2 }).innerText();
    const transactionId = await card.getAttribute("data-transaction-id");
    const before = await (await page.request.get(`/api/transactions/${transactionId}`)).json();
    await card.getByRole("button", { name: "Skip", exact: true }).click();
    await expect(page.locator(".review-history-row").filter({ hasText: description }).first()).toContainText("Skipped");
    const after = await (await page.request.get(`/api/transactions/${transactionId}`)).json();
    expect(after).toEqual(before);
    const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
    expect(width.scroll).toBeLessThanOrEqual(width.inner);
  });
});
