#!/usr/bin/env node
// Checks the proposal page in Chromium and takes the review screenshots into design/icon-proposal/.review/.
//
//   PLAYWRIGHT=/path/to/node_modules/playwright node design/icon-proposal/tools/check.cjs [port]
//
// It serves the directory itself with python3 -m http.server on 127.0.0.1 and stops the server when done. It checks:
// no console errors or page errors, no request to anything but that server, no horizontal overflow at 360, 390, 768,
// 1024 and 1440 px, every concept and both preview themes reaching every preview, keyboard selection, and that the
// SVG masters in assets/ match what icons.js draws.
"use strict";
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const dir = path.resolve(__dirname, "..");
const port = Number(process.argv[2] || 8139);
const base = `http://127.0.0.1:${port}/`;
const shots = path.join(dir, ".review");
fs.mkdirSync(shots, { recursive: true });

const failures = [];
const fail = (message) => { failures.push(message); console.log(`FAIL ${message}`); };
const ok = (message) => console.log(`ok   ${message}`);

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("The test server did not start");
}

async function ready(page) {
  await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
  await page.waitForFunction(() => [...document.querySelectorAll("canvas[data-raster]")].every((c) => c.dataset.rendered));
}

(async () => {
  const server = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1", "--directory", dir], { stdio: "ignore" });
  let browser;
  try {
    await waitForServer();
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    const page = await context.newPage();
    const external = [];
    const problems = [];
    page.on("request", (request) => { const url = request.url(); if (!url.startsWith(base) && !url.startsWith("data:")) external.push(url); });
    page.on("requestfailed", (request) => problems.push(`request failed: ${request.url()}`));
    page.on("response", (response) => { if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`); });
    page.on("console", (message) => { if (["error", "warning"].includes(message.type())) problems.push(`console ${message.type()}: ${message.text()}`); });
    page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));

    await page.goto(`${base}?concept=running&theme=light`);
    await ready(page);

    // Every concept and both preview themes reach every preview.
    for (const theme of ["dark", "light"]) {
      for (const concept of ["level", "bottom", "bars", "running"]) {
        await page.click(`label[for="c-${concept}"]`);
        await page.click(`label[for="t-${theme}"]`);
        await page.waitForFunction(([c, t]) => [...document.querySelectorAll("canvas[data-ic='sel']")].every((x) => x.dataset.rendered === `${c}:${t}`), [concept, theme]);
        const result = await page.evaluate(([c, t]) => {
          const icons = [...document.querySelectorAll(".ic[data-ic='sel']")];
          return {
            icons: icons.length,
            wrong: icons.filter((el) => el.dataset.rendered !== c || !el.querySelector("svg")).length,
            preview: document.documentElement.dataset.preview === t,
            card: document.querySelector(".card.is-on")?.dataset.card,
            names: [...document.querySelectorAll("[data-name]")].every((s) => s.textContent.length > 0),
            startBg: getComputedStyle(document.querySelector(".start")).backgroundColor,
            readmeBg: getComputedStyle(document.querySelector(".readme")).backgroundColor,
          };
        }, [concept, theme]);
        if (result.wrong || !result.preview || result.card !== concept || !result.names) fail(`${concept}/${theme}: ${JSON.stringify(result)}`);
        else ok(`${concept}/${theme}: ${result.icons} icon previews and every raster updated (Start ${result.startBg}, README ${result.readmeBg})`);
      }
    }

    // Keyboard: arrow keys move through the concept radio group.
    await page.focus("#c-running");
    await page.keyboard.press("ArrowRight");
    const keyed = await page.evaluate(() => document.querySelector("#c-level").checked && document.querySelector(".card.is-on").dataset.card);
    if (keyed === "level") ok("keyboard: ArrowRight in the concept group selects Level"); else fail(`keyboard selection gave ${keyed}`);
    await page.keyboard.press("ArrowLeft");

    // The masters in assets/ are what icons.js draws.
    const mismatched = await page.evaluate(async () => {
      const I = window.SaldoIcons;
      const files = {
        "saldo-running-line.svg": ["running", { title: "Saldo" }],
        "saldo-running-line-mono.svg": ["running", { mode: "mono", title: "Saldo" }],
        "saldo-running-line-attention.svg": ["running", { attention: true, title: "Saldo, needs attention" }],
        "saldo-level.svg": ["level", { title: "Saldo" }],
        "saldo-bottom-line.svg": ["bottom", { title: "Saldo" }],
        "saldo-three-bars.svg": ["bars", { title: "Saldo" }],
      };
      const bad = [];
      for (const [name, [key, options]] of Object.entries(files)) {
        const text = (await (await fetch(`assets/${name}`)).text()).trim();
        const expected = I.svg(key, { ...options, id: name.replace(/\.svg$/, "") }).replace("<svg ", '<svg width="48" height="48" ');
        if (text !== expected) bad.push(name);
      }
      return bad;
    });
    if (mismatched.length) fail(`assets differ from icons.js: ${mismatched.join(", ")}`); else ok("assets/ masters match icons.js");

    // No horizontal overflow.
    for (const width of [360, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(150);
      const over = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const wide = [...document.querySelectorAll("body *")].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width && r.right > vw + 0.5 && !el.closest(".sr-only");
        }).slice(0, 5).map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join(".")} right=${Math.round(el.getBoundingClientRect().right)}`);
        return { scroll: document.documentElement.scrollWidth, vw, wide };
      });
      if (over.scroll > over.vw || over.wide.length) fail(`overflow at ${width}px: ${JSON.stringify(over)}`);
      else ok(`no horizontal overflow at ${width}px`);
    }

    // Screenshots.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}?concept=running&theme=light`);
    await ready(page);
    await page.screenshot({ path: path.join(shots, "full-1440-light.png"), fullPage: true });
    for (const [name, selector] of [["closeup-sizes.png", ".size-row"], ["closeup-rasters.png", ".mag"], ["closeup-tray.png", ".trays"], ["closeup-taskbars.png", ".taskbars"], ["closeup-construction.png", ".construct"]]) {
      await page.locator(selector).screenshot({ path: path.join(shots, name) });
    }
    for (const concept of ["level", "bottom", "bars"]) {
      await page.goto(`${base}?concept=${concept}&theme=light`);
      await ready(page);
      await page.locator(".trays").screenshot({ path: path.join(shots, `closeup-tray-${concept}.png`) });
      await page.locator(".mag").screenshot({ path: path.join(shots, `closeup-rasters-${concept}.png`) });
    }

    const dark = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
    const darkPage = await dark.newPage();
    darkPage.on("console", (message) => { if (["error", "warning"].includes(message.type())) problems.push(`console ${message.type()}: ${message.text()}`); });
    darkPage.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
    await darkPage.goto(`${base}?concept=running&theme=dark`);
    await ready(darkPage);
    await darkPage.screenshot({ path: path.join(shots, "full-1440-dark.png"), fullPage: true });
    await darkPage.locator(".mag").screenshot({ path: path.join(shots, "closeup-rasters-dark.png") });

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "light", deviceScaleFactor: 2 });
    const phonePage = await phone.newPage();
    await phonePage.goto(`${base}?concept=running&theme=light`);
    await ready(phonePage);
    await phonePage.screenshot({ path: path.join(shots, "full-390-light.png"), fullPage: true });

    if (external.length) fail(`requests outside the local server: ${[...new Set(external)].join(", ")}`); else ok("no request outside the local server");
    if (problems.length) fail(`console, page or request problems:\n  ${problems.join("\n  ")}`); else ok("no console errors, page errors or failed requests");
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll checks passed");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => { console.error(error); process.exit(1); });
