import { expect, test, type Page } from "@playwright/test";
import { connectedAccount, mockDesktopHost, sse } from "./desktop-host";
import { daysAgo, seeded } from "./fixture.mjs";

const crumbs = (page: Page) => page.getByRole("navigation", { name: "Breadcrumb" });
const current = (page: Page) => crumbs(page).locator("[aria-current=page]");
const row = (page: Page, name: string) => page.locator(".flow-list").getByRole("button", { name: new RegExp(`^${name}`) });
const chip = (page: Page, name: string) => page.getByRole("group", { name: "Paid with" }).getByRole("button", { name, exact: true });
const total = (page: Page) => page.locator(".flow-head .metric strong");
const map = (page: Page) => page.locator(".flow-map");
const tile = (page: Page, key: string) => map(page).locator(`.flow-tile[data-key="${key}"]`);
const byMonth = (page: Page) => page.getByRole("heading", { name: "By month" });
const sorted = (values: Array<string | null>) => values.map(String).sort();

test.describe("spending and income", () => {
  test("drills from categories to a merchant's transactions, and Back walks up again", async ({ page }) => {
    await page.goto("/#spending");
    await expect(current(page)).toHaveText("Spending");
    await expect(page.getByRole("heading", { name: "By category" })).toBeVisible();

    await row(page, "Food and drinks").click();
    await expect(current(page)).toHaveText("Food and drinks");
    await expect(page).toHaveURL(/#spending\?category=Food\+and\+drinks$/);
    await expect(page.getByRole("heading", { name: "By merchant" })).toBeVisible();
    // A PIX is named after who was paid; a card purchase after its description.
    await expect(row(page, "Grocery Store")).toBeVisible();
    await row(page, seeded.cardMerchant).click();
    await expect(current(page)).toHaveText(seeded.cardMerchant);
    const table = page.locator(".flow-table tbody tr");
    await expect(table).toHaveCount(2);
    await expect(table.first()).toContainText(seeded.accounts.card);

    // The detail is read-only: nothing to edit or save.
    await table.first().getByRole("button", { name: seeded.cardMerchant }).click();
    const detail = page.getByRole("dialog", { name: seeded.cardMerchant });
    await expect(detail).toContainText("Food and drinks");
    await expect(detail.getByRole("textbox")).toHaveCount(0);
    await expect(detail.getByRole("combobox")).toHaveCount(0);
    await expect(detail.getByRole("button")).toHaveText(["×"]);
    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);

    // A reload keeps the place.
    await page.reload();
    await expect(current(page)).toHaveText(seeded.cardMerchant);
    await expect(table).toHaveCount(2);

    await page.goBack();
    await expect(current(page)).toHaveText("Food and drinks");
    await expect(row(page, seeded.cardMerchant)).toBeVisible();
    await page.goBack();
    await expect(current(page)).toHaveText("Spending");
    await expect(page.getByRole("heading", { name: "By category" })).toBeVisible();

    // Every crumb leads back up, and the whole scope can be listed from any level above a merchant.
    await row(page, "Food and drinks").click();
    await page.getByRole("button", { name: /^View all \d+ transactions$/ }).click();
    await expect(current(page)).toHaveText("All transactions");
    await expect(table).toHaveCount(5);
    await crumbs(page).getByRole("button", { name: "Spending" }).click();
    await expect(current(page)).toHaveText("Spending");
  });

  test("filters by one source or several, and keeps the filter while drilling", async ({ page }) => {
    await page.goto("/#spending");
    await expect(chip(page, "All")).toHaveAttribute("aria-pressed", "true");
    await chip(page, seeded.accounts.card).click();
    await expect(chip(page, seeded.accounts.card)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(page, "All")).toHaveAttribute("aria-pressed", "false");
    // Hotel 890, two flight installments of 420 and two coffees of 38.50 and 41.20.
    await expect(total(page)).toHaveText("R$1,810");
    await expect(row(page, "Housing")).toHaveCount(0);
    await chip(page, "PIX").click();
    await expect(row(page, "Housing")).toBeVisible();

    await row(page, "Food and drinks").click();
    await expect(chip(page, seeded.accounts.card)).toHaveAttribute("aria-pressed", "true");
    await expect(chip(page, "PIX")).toHaveAttribute("aria-pressed", "true");
    await expect(row(page, "Grocery Store")).toBeVisible();
    await expect(row(page, seeded.cardMerchant)).toBeVisible();
    await expect(row(page, "Sunrise Bakery")).toHaveCount(0);

    await chip(page, "All").click();
    await expect(chip(page, "PIX")).toHaveAttribute("aria-pressed", "false");
    await expect(row(page, "Sunrise Bakery")).toBeVisible();
    // Changing a filter does not add a step for Back to walk through.
    await page.goBack();
    await expect(current(page)).toHaveText("Spending");
  });

  test("a month on the chart narrows the period to the part of that month it covers", async ({ page }) => {
    const label = (month: string) => {
      const [year, value] = month.split("-").map(Number);
      return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, value - 1, 15)));
    };
    const lastDay = (month: string) => {
      const [year, value] = month.split("-").map(Number);
      return `${month}-${String(new Date(Date.UTC(year, value, 0)).getUTCDate()).padStart(2, "0")}`;
    };
    // A period that starts in the middle of a month two months back and ends today.
    const today = daysAgo(0);
    const start = new Date(`${today.slice(0, 7)}-15T12:00:00Z`);
    start.setUTCMonth(start.getUTCMonth() - 2);
    const from = start.toISOString().slice(0, 10);
    await page.goto("/#spending");
    await page.getByLabel("From date").fill(from);
    await page.getByLabel("To date").fill(today);
    await expect(page.locator(".flow-chart .recharts-bar-rectangle")).toHaveCount(3);

    // Its first month keeps the period's start, and ends with the month.
    await page.getByRole("button", { name: `Show ${label(from.slice(0, 7))} only` }).click();
    await expect(page.getByLabel("From date")).toHaveValue(from);
    await expect(page.getByLabel("To date")).toHaveValue(lastDay(from.slice(0, 7)));
    await expect(page.locator(".flow-chart .recharts-bar-rectangle")).toHaveCount(1);

    // The current month starts with the month and keeps the period's end, today.
    await page.getByLabel("From date").fill(from);
    await page.getByLabel("To date").fill(today);
    await page.getByRole("button", { name: `Show ${label(today.slice(0, 7))} only` }).click();
    await expect(page.getByLabel("From date")).toHaveValue(`${today.slice(0, 7)}-01`);
    await expect(page.getByLabel("To date")).toHaveValue(today);
  });

  test("keeps uncategorized spending apart, with no chat to send it to under plain saldo serve", async ({ page }) => {
    await page.goto("/#spending");
    const uncategorized = page.locator(".flow-uncategorized");
    await expect(uncategorized).toContainText("Uncategorized");
    await expect(uncategorized).toContainText(/\d+ transactions?/);
    await expect(page.locator(".flow-list > li").last()).toHaveClass(/flow-uncategorized/);
    await expect(page.getByRole("button", { name: "Categorize in chat" })).toHaveCount(0);

    await uncategorized.getByRole("button", { name: /^Uncategorized/ }).click();
    await expect(current(page)).toHaveText("Uncategorized");
    await expect(row(page, seeded.uncategorized.description)).toBeVisible();
    await expect(row(page, seeded.payee)).toBeVisible();
    await expect(page.getByRole("button", { name: "Categorize in chat" })).toHaveCount(0);
  });

  test("maps the breakdown as blocks that lead where the list's rows do", async ({ page }) => {
    await page.goto("/#spending");
    await expect(page.getByRole("heading", { name: "Where it went" })).toBeVisible();
    // One image with a description for screen readers, not a second set of buttons beside the list's.
    await expect(page.getByRole("img", { name: /^Spending by category\. Largest: / })).toBeVisible();
    await expect(map(page).getByRole("button")).toHaveCount(0);
    await expect(byMonth(page)).toBeVisible();
    await expect(page.locator(".flow-head").getByRole("heading", { name: "By month" })).toHaveCount(0);
    // A block for every category in the list, and one for Uncategorized, which the list keeps apart.
    // Read together and retried: the chart draws its blocks a moment after the list has its rows.
    const listed = () => page.locator(".flow-list > li:not(.flow-uncategorized) .flow-row-label").allTextContents();
    const mapped = () => map(page).locator(".flow-tile[data-kind=row]").evaluateAll((tiles) => tiles.map((item) => item.getAttribute("data-key")));
    await expect.poll(async () => (await listed()).length).toBeGreaterThan(3);
    await expect.poll(async () => JSON.stringify(sorted(await mapped())) === JSON.stringify(sorted(await listed()))).toBe(true);
    await expect(map(page).locator(".flow-tile[data-kind=uncategorized]")).toHaveAttribute("data-key", "Uncategorized");
    await expect(map(page).locator(".flow-tile[data-kind=pooled]")).toHaveCount(0);

    await tile(page, "Housing").click();
    await expect(current(page)).toHaveText("Housing");
    await expect(page).toHaveURL(/#spending\?category=Housing$/);
    // The merchant level is mapped too, block for row.
    await expect(page.getByRole("img", { name: /^Housing by merchant\. / })).toBeVisible();
    await expect(map(page).locator(".flow-tile")).toHaveCount(await page.locator(".flow-list .flow-row").count());
    await expect(byMonth(page)).toBeVisible();

    await page.goBack();
    await expect(current(page)).toHaveText("Spending");
    await tile(page, "Uncategorized").click();
    await expect(current(page)).toHaveText("Uncategorized");
    await expect(page).toHaveURL(/#spending\?category=Uncategorized$/);
    await expect(tile(page, seeded.uncategorized.description)).toHaveCount(1);

    // Once only transactions are left there is nothing to break down, and the head row is the total and the months.
    await row(page, seeded.uncategorized.description).click();
    await expect(current(page)).toHaveText(seeded.uncategorized.description);
    await expect(page.locator(".flow-table tbody tr").first()).toBeVisible();
    await expect(map(page)).toHaveCount(0);
    await expect(page.locator(".flow-head").getByRole("heading", { name: "By month" })).toBeVisible();
    await page.goBack();
    await page.getByRole("button", { name: /^View all \d+ transactions?$/ }).click();
    await expect(current(page)).toHaveText("All transactions");
    await expect(map(page)).toHaveCount(0);
    await expect(byMonth(page)).toBeVisible();
  });

  test("pools the long tail of merchants into one block, and the list still has every one", async ({ page }) => {
    await page.goto("/#spending?category=Shopping");
    await expect(page.locator(".flow-list .flow-row")).toHaveCount(seeded.fillerCount);
    await expect(map(page).locator(".flow-tile[data-kind=row]")).toHaveCount(14);
    const pooled = map(page).locator(".flow-tile[data-kind=pooled]");
    await expect(pooled).toContainText(`${seeded.fillerCount - 14} smaller ones`);
    await expect(pooled).not.toHaveAttribute("data-key", /./);
    // It leads nowhere new: the page stays where it is and brings the full list into view.
    await pooled.click();
    await expect(page.locator(".flow-ranked")).toBeInViewport();
    await expect(current(page)).toHaveText("Shopping");
    await expect(page).toHaveURL(/#spending\?category=Shopping$/);
  });

  test("opens a transaction that has no bank status", async ({ page }) => {
    // Sync stores a missing status as null; the drawer then leaves the status out.
    await page.route("**/api/flows/transactions?*", async (route) => {
      const body = await (await route.fetch()).json() as { total: number; rows: Array<Record<string, unknown>> };
      await route.fulfill({ json: { ...body, rows: body.rows.map((item) => ({ ...item, status: null })) } });
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/#spending?category=Food+and+drinks&merchant=${encodeURIComponent(seeded.cardMerchant)}`);
    await page.locator(".flow-table tbody tr").first().getByRole("button", { name: seeded.cardMerchant }).click();
    const detail = page.getByRole("dialog", { name: seeded.cardMerchant });
    await expect(detail).toContainText("Food and drinks");
    await expect(detail.locator("dt", { hasText: /^Status$/ })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a refresh that leaves fewer rows than the open page goes to the last page left", async ({ page }) => {
    // Stand for a sync that took ten rows out of the scope: a new sync time, and a listing that stops at 50.
    let synced = false;
    await page.route("**/api/meta", async (route) => {
      const body = await (await route.fetch()).json();
      await route.fulfill({ json: synced ? { ...body, lastSyncedAt: `${daysAgo(0)}T23:59:59Z` } : body });
    });
    await page.route("**/api/flows/transactions?*", async (route) => {
      const body = await (await route.fetch()).json() as { total: number; rows: unknown[] };
      if (!synced) return route.fulfill({ json: body });
      const offset = Number(new URL(route.request().url()).searchParams.get("offset"));
      await route.fulfill({ json: { total: 50, rows: offset >= 50 ? [] : body.rows } });
    });
    await page.goto("/#spending?category=Shopping&view=transactions");
    const table = page.locator(".flow-table tbody tr");
    await expect(table).toHaveCount(50);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page.getByText(`Page 2 of ${Math.ceil(seeded.fillerCount / 50)}`)).toBeVisible();
    await expect(table).toHaveCount(seeded.fillerCount - 50);
    synced = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(table).toHaveCount(50);
    await expect(page.locator(".pagination")).toHaveCount(0);
  });

  test("Income has the same drill-down, through what the money was received through", async ({ page }) => {
    await page.goto("/#income");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Income");
    await expect(page.getByRole("group", { name: "Received through" })).toBeVisible();
    await expect(current(page)).toHaveText("Income");
    await expect(page.getByRole("heading", { name: "Where it came from" })).toBeVisible();
    await expect(tile(page, "Income")).toHaveCount(1);
    await expect(byMonth(page)).toBeVisible();
    await row(page, "Income").click();
    await row(page, "Salary Payment").click();
    await expect(page.locator(".flow-table tbody tr")).toHaveCount(3);
    await expect(page).toHaveURL(/#income\?category=Income&merchant=Salary\+Payment$/);
  });
});

test.describe("spending in the desktop app", () => {
  test("hands uncategorized spending to Chat, which asks about it in a new conversation", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("saldo-chat-notice", "11"));
    const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "text", delta: "Let us look." }, { type: "done" }]) }) } });
    const questions = () => mock.sent("POST", "/api/assistant/turns").map((turn) => turn.body as { history: unknown[]; question: string });
    await page.goto("/#spending");
    await chip(page, seeded.accounts.card).click();
    await chip(page, "PIX").click();
    await page.locator(".flow-uncategorized").getByRole("button", { name: "Categorize in chat" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Chat");
    await expect(page).toHaveURL(/#chat$/);
    await expect(page.getByRole("article", { name: "Answer" })).toContainText("Let us look.");
    expect(questions()).toHaveLength(1);
    expect(questions()[0].history).toEqual([]);
    expect(questions()[0].question).toMatch(/^Help me categorize my uncategorized spending from \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\. Only what was paid with: Platinum Card, PIX\.$/);

    // A second request starts over: the earlier exchange is neither shown nor sent as history.
    await page.goto("/#spending?category=Uncategorized");
    await expect(page.locator(".flow-callout")).toContainText("without a category");
    await page.locator(".flow-callout").getByRole("button", { name: "Categorize in chat" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Chat");
    await expect.poll(() => questions().length).toBe(2);
    expect(questions()[1].history).toEqual([]);
    expect(questions()[1].question).toMatch(/^Help me categorize my uncategorized spending from \S+ to \S+\.$/);
    await expect(page.getByRole("article", { name: "Answer" })).toHaveCount(1);

    // Inside one merchant of Uncategorized, the question keeps that merchant.
    await page.goto("/#spending?category=Uncategorized");
    await row(page, seeded.uncategorized.description).click();
    await expect(current(page)).toHaveText(seeded.uncategorized.description);
    await page.locator(".flow-callout").getByRole("button", { name: "Categorize in chat" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Chat");
    await expect.poll(() => questions().length).toBe(3);
    expect(questions()[2].question).toMatch(new RegExp(`^Help me categorize my uncategorized spending from \\S+ to \\S+\\. Only the ones from: ${seeded.uncategorized.description}\\.$`));
  });

  test("a long merchant shows its label and Chat is asked about its whole name", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("saldo-chat-notice", "11"));
    const mock = await mockDesktopHost(page, { account: connectedAccount(), on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "done" }]) }) } });
    // The fixture has no name past the limit, so the answer stands in for one: a key, a cut label and the whole name.
    const name = "Invented Long Shop ".repeat(12).trim();
    const label = `${name.slice(0, 199)}…`;
    await page.route("**/api/flows?*", async (route) => {
      const body = await (await route.fetch()).json();
      if (!new URL(route.request().url()).searchParams.has("merchant")) return route.fulfill({ json: body });
      await route.fulfill({ json: { ...body, selected: { ...body.selected, merchant: { key: body.selected.merchant.key, label, name } } } });
    });
    await page.goto(`/#spending?category=Uncategorized&merchant=${encodeURIComponent(seeded.uncategorized.description)}`);
    await expect(current(page)).toHaveText(label);
    await expect(page.locator(".flow-head .metric")).toContainText(label);
    // The address keeps the key.
    expect(await page.evaluate(() => new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1)).get("merchant"))).toBe(seeded.uncategorized.description);
    await page.locator(".flow-callout").getByRole("button", { name: "Categorize in chat" }).click();
    await expect.poll(() => mock.sent("POST", "/api/assistant/turns").length).toBe(1);
    const question = (mock.sent("POST", "/api/assistant/turns")[0].body as { question: string }).question;
    expect(question.endsWith(` Only the ones from: ${name}.`)).toBe(true);
  });

  test("a request made before ChatGPT is connected is dropped when the person leaves Chat", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("saldo-chat-notice", "11"));
    const mock = await mockDesktopHost(page, { on: { "POST /api/assistant/turns": () => ({ sse: sse([{ type: "done" }]) }) } });
    await page.goto("/#spending");
    await page.locator(".flow-uncategorized").getByRole("button", { name: "Categorize in chat" }).click();
    await expect(page.getByRole("heading", { name: "Connect ChatGPT to start chatting" })).toBeVisible();
    await page.getByRole("button", { name: "Spending", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Spending");
    mock.account = connectedAccount();
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Ask about your money" })).toBeVisible();
    expect(mock.sent("POST", "/api/assistant/turns")).toHaveLength(0);
  });

  test("offers no Chat button when the host has no assistant", async ({ page }) => {
    await mockDesktopHost(page, { assistant: false });
    await page.goto("/#spending");
    await expect(page.locator(".flow-uncategorized")).toBeVisible();
    await expect(page.getByRole("button", { name: "Categorize in chat" })).toHaveCount(0);
  });
});
