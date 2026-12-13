import { expect, test } from "./browser";
import { mockDesktopHost } from "./desktop-host";

// Compare real control bounds, independent of font rendering and chart data.
// Inner tables may scroll horizontally, but the window and its controls must fit.
const views = [
  { hash: "spending", ready: ".flow-head .metric", control: ".flow-sources button", dates: true },
  { hash: "income", ready: ".flow-head .metric", control: ".flow-sources button", dates: true },
  { hash: "activity", ready: "tbody tr", control: ".searchbox input", dates: true },
  { hash: "cards", ready: ".card-tile:not(.all-cards)", control: ".all-cards", dates: true },
  { hash: "review", ready: ".review-scope-counts", control: ".review-toolbar button", dates: true },
  { hash: "plan", ready: ".month-switcher", control: ".month-switcher button" },
  { hash: "flexible", ready: ".month-switcher", control: ".month-switcher button" },
  { hash: "settings", ready: ".settings-facts", control: ".settings-page button" },
  { hash: "chat", ready: ".chat-gate", control: ".chat-gate .primary" },
];

for (const { hash, ready, control, dates } of views) {
  test(`desktop ${hash} controls remain visible and unobstructed at split-screen and full width`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mockDesktopHost(page);
    await page.goto(`/#${hash}`);
    await expect(page.locator(ready).first()).toBeVisible();
    for (const size of [{ width: 800, height: 600 }, { width: 1280, height: 800 }]) {
      await test.step(`${size.width} × ${size.height}`, async () => {
        await page.setViewportSize(size);
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
        if (hash === "flexible") {
          const breakdown = page.locator(".source-breakdown-grid");
          await expect.poll(() => breakdown.evaluate((grid) => grid.scrollWidth - grid.clientWidth)).toBeLessThanOrEqual(0);
        }
        const controls = [
          page.locator(".sidebar-end button"), page.locator(".theme-toggle"),
          page.locator(".sync-indicator button"), page.locator(control).first(),
        ];
        if (dates) controls.push(page.getByLabel("From date"), page.getByLabel("To date"));
        for (const target of controls) {
          await expect(target).toBeInViewport({ ratio: 1 });
          await expect.poll(() => target.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }), { message: `${target} should receive pointer input at its center` }).toBe(true);
        }
      });
    }
  });
}
