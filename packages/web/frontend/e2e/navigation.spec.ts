import { expect, test } from "@playwright/test";

const PAGES = [
  { nav: "Plan", title: "Plan vs actual", hash: "plan", dated: false },
  { nav: "Flexible spending", title: "Flexible spending", hash: "flexible", dated: false },
  { nav: "Cards", title: "Cards", hash: "cards", dated: true },
  { nav: "Activity", title: "Activity", hash: "activity", dated: true },
  { nav: "Review", title: "Transaction review", hash: "review", dated: true },
];

test.describe("shell navigation", () => {
  test("reaches every page and shows the date range only where it applies", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await expect(page.locator(".sidebar nav button")).toHaveCount(5);
    for (const target of PAGES) {
      await page.getByRole("button", { name: target.nav, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(target.title);
      await expect(page).toHaveURL(new RegExp(`#${target.hash}$`));
      const range = page.getByLabel("From date");
      if (target.dated) await expect(range).toBeVisible();
      else await expect(range).toHaveCount(0);
    }
  });

  test("plain saldo serve has no Settings, Chat or sync controls", async ({ page }) => {
    const host = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/host");
    await page.goto("/");
    expect((await host).status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await expect(page.locator(".sync")).toBeVisible();
    for (const name of ["Settings", "Chat", "Sync now"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
    await page.goto("/#settings");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    await page.goto("/#chat");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
  });

  test("toggles the theme and remembers the choice across a reload", async ({ page }) => {
    await page.goto("/");
    const toggle = page.getByRole("button", { name: /Switch to (light|dark) theme/ });
    const wasDark = (await toggle.getAttribute("aria-label"))?.includes("light");
    await toggle.click();
    const expected = wasDark ? "light" : "dark";
    await expect(page.locator("html")).toHaveAttribute("data-theme", expected);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", expected);
  });

  test("moves between every page without throwing", async ({ page }) => {
    const crashes: string[] = [];
    page.on("pageerror", (error) => crashes.push(error.message));
    await page.goto("/");
    for (const nav of ["Plan", "Flexible spending", "Cards", "Activity", "Review"]) {
      await page.getByRole("button", { name: nav, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    }
    expect(crashes).toEqual([]);
  });

  test("folds the sidebar to an icon rail and remembers it across a reload", async ({ page }) => {
    await page.goto("/");
    const shell = page.locator(".shell");
    const plan = page.getByRole("button", { name: "Plan", exact: true });
    await expect(shell).not.toHaveClass(/rail-collapsed/);
    const expanded = (await page.locator(".sidebar").boundingBox())!.width;

    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect(shell).toHaveClass(/rail-collapsed/);
    // The labels are only clipped, so navigation stays reachable by name.
    await expect(plan).toBeVisible();
    await plan.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan vs actual");
    expect((await page.locator(".sidebar").boundingBox())!.width).toBeLessThan(expanded);

    await page.reload();
    await expect(shell).toHaveClass(/rail-collapsed/);
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(shell).not.toHaveClass(/rail-collapsed/);
    await page.reload();
    await expect(shell).not.toHaveClass(/rail-collapsed/);
  });

  test("applies a quick date-range preset to the period inputs", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Activity", exact: true }).click();
    await page.getByRole("button", { name: "This month", exact: true }).click();
    const today = new Date();
    const firstOfMonth = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, "0")}-01`;
    await expect(page.getByLabel("From date")).toHaveValue(firstOfMonth);
    await page.getByRole("button", { name: "YTD", exact: true }).click();
    await expect(page.getByLabel("From date")).toHaveValue(`${today.getUTCFullYear()}-01-01`);
  });
});
