import fs from "node:fs";
import http from "node:http";
import { type BrowserWindow, nativeImage } from "electron";
import type { Backend } from "./backend-host.js";
import { backendOrigin, restartingPage, TOKEN_HEADER } from "./guards.js";
import { expect, runChecks } from "./smoke-checks.js";
import { createWindow } from "./window.js";

// `--smoke`: starts the real backend against an empty ledger in a temporary SALDO_HOME and checks, with no one at
// the keyboard, the pieces most likely to break once packaged. One line per check; the exit code says whether all
// passed. Main has already pointed userData and SALDO_HOME at a temporary directory.

export const SMOKE_DEADLINE_MS = 90_000;
/** What the dashboard rendered, read in the page: its stable hooks first, then (fallback, for a dashboard built
 * without them) the headings of the setup screen and of the page shown when it could not start. Empty while it has
 * rendered none of these. */
const RENDERED = `(() => {
  const has = (selector) => document.querySelector(selector) !== null;
  const heading = (selector) => document.querySelector(selector)?.textContent ?? "";
  if (has('[data-testid="saldo-start-failed"]')) return "start-failed";
  if (has('[data-testid="saldo-setup"]')) return "setup";
  if (has('[data-testid="saldo-dashboard"]')) return "dashboard";
  if (heading("#root h2") === "Saldo could not start") return "start-failed (by its heading)";
  if (heading("#root h1") === "Welcome to Saldo") return "setup (by its heading)";
  return "";
})()`;

/** Polls `read` until `done` accepts its value or `ms` pass; returns the last value either way. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() >= end) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export interface SmokeOptions {
  backend: Backend;
  errorPage: string;
  preload: string;
  trayIcons: { normal: string; attention: string };
  /** Where the backend must have created the empty ledger: inside the temporary SALDO_HOME. */
  ledgerFile: string;
  setOrigin: (origin: string) => void;
  /** Makes the window main's own, so main's handling of a lost backend acts on it. */
  adopt: (window: BrowserWindow) => void;
  /** Resolves when main has heard that the backend exited on its own. */
  backendLost: () => Promise<void>;
  /** Settles once main has moved its window off the lost backend's page. */
  retired: () => Promise<void>;
}

/** Listens on 127.0.0.1:`port` as soon as the OS lets it, the way another program could take a lost backend's port,
 * and records every request, with its body, that reaches it. */
async function squat(port: number) {
  const seen: string[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => { seen.push(`${request.method} ${request.url} ${body}`); response.end("listening"); });
  });
  const end = Date.now() + 10_000;
  for (;;) {
    const error = await new Promise<Error | null>((resolve) => { server.once("error", resolve); server.listen(port, "127.0.0.1", () => resolve(null)); });
    if (!error) break;
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || Date.now() >= end) throw error;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

export async function runSmoke(options: SmokeOptions): Promise<number> {
  let origin = "";
  const get = (route: string, token?: string) => fetch(`${origin}${route}`, { headers: token ? { [TOKEN_HEADER]: token } : {}, signal: AbortSignal.timeout(10_000) });
  const open = () => createWindow({ preload: options.preload, bounds: null, errorPage: options.errorPage, origin: () => origin || null, onRetry: () => {} });
  const window = open();
  options.adopt(window);
  // A second page of the same backend that main knows nothing of, so nothing retires it: what the request filter
  // alone must stop once that backend is gone.
  const stale = open();
  let squatter: Awaited<ReturnType<typeof squat>> | undefined;
  let lostToken: string | null = null;
  try {
    const result = await runChecks([
      { name: "tray icons", run: () => {
        for (const file of Object.values(options.trayIcons)) expect(!nativeImage.createFromPath(file).isEmpty(), `cannot load ${file}`);
      } },
      { name: "backend starts", run: async () => {
        origin = backendOrigin(await options.backend.start());
        options.setOrigin(origin);
      } },
      { name: "ledger is in the temporary SALDO_HOME", run: () => expect(fs.existsSync(options.ledgerFile), `no ledger at ${options.ledgerFile}`) },
      { name: "health answers with the token", run: async () => {
        const response = await get("/api/health", options.backend.token() ?? undefined);
        expect(response.ok, `status ${response.status}`);
      } },
      { name: "health refuses a request without the token", run: async () => {
        const response = await get("/api/health");
        expect(response.status === 401, `status ${response.status}`);
      } },
      { name: "host reports desktop", run: async () => {
        const response = await get("/api/host", options.backend.token() ?? undefined);
        expect(response.ok, `status ${response.status}`);
        const body = await response.json() as { desktop?: unknown };
        expect(body.desktop === true, "desktop is not true");
      } },
      // The static page has an empty #root either way; only the dashboard's script, run against the backend, renders
      // the first-run setup screen an empty ledger without keys opens on (or the dashboard, were there data).
      { name: "window renders the dashboard", run: async () => {
        await window.loadURL(`${origin}/`);
        const rendered: string = await until(() => window.webContents.executeJavaScript(RENDERED), (seen: string) => seen !== "", 30_000);
        expect(rendered !== "", "the dashboard rendered nothing within 30 s");
        expect(!rendered.startsWith("start-failed"), `the dashboard could not start: it shows ${rendered}`);
        console.log(`     the window shows: ${rendered}`);
      } },
      { name: "window requests carry the token", run: async () => {
        const status = await window.webContents.executeJavaScript(`fetch("/api/health", { cache: "no-store" }).then((response) => response.status)`);
        expect(status === 200, `status ${status}`);
      } },
      { name: "safe query runs in the backend", run: async () => {
        const peer = options.backend.peer();
        expect(peer, "the backend is not running");
        const { rows } = await peer.call("smoke.query", null);
        expect(rows === 1, `${rows} rows`);
      } },
      { name: "a page of a lost backend reaches nothing on its port", run: async () => {
        await stale.loadURL(`${origin}/`);
        const lostOrigin = origin;
        const pid = options.backend.pid();
        expect(pid, "the backend has no process");
        lostToken = options.backend.token();
        const lost = options.backendLost();
        process.kill(pid, "SIGKILL");
        await lost;
        squatter = await squat(Number(new URL(lostOrigin).port));
        const probe = await fetch(`${lostOrigin}/probe`, { signal: AbortSignal.timeout(10_000) });
        expect(await probe.text() === "listening", "the port's new listener does not answer");
        const outcome = await stale.webContents.executeJavaScript(`fetch("/api/settings/pluggy", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientSecret: "smoke-canary" }) })
          .then((response) => location.origin + " got " + response.status, () => location.origin + " cancelled")`);
        expect(outcome === `${lostOrigin} cancelled`, `the page's request was not cancelled: ${outcome}`);
        expect(squatter.seen.length === 1 && !squatter.seen.some((line) => line.includes("smoke-canary")), `the port's new listener saw ${JSON.stringify(squatter.seen)}`);
      } },
      { name: "main's window leaves the lost backend's page", run: async () => {
        await options.retired();
        const shown = window.webContents.getURL();
        expect(shown === options.errorPage, `the window shows ${shown}`);
        // The page has two states and no script; each must show its own heading only.
        const headings = `[...document.querySelectorAll("h1")].filter((heading) => heading.offsetParent !== null).map((heading) => heading.textContent).join("|")`;
        for (const [page, heading] of [[options.errorPage, "Saldo stopped working"], [restartingPage(options.errorPage), "Saldo is starting again"]]) {
          await window.loadURL(page);
          const visible = await window.webContents.executeJavaScript(headings);
          expect(visible === heading, `${page} shows ${JSON.stringify(visible)}`);
        }
      } },
      { name: "a restarted backend takes a new token", run: async () => {
        await squatter?.close();
        origin = backendOrigin(await options.backend.start());
        options.setOrigin(origin);
        const token = options.backend.token();
        expect(token && lostToken && token !== lostToken, "the token did not change");
        const old = await get("/api/health", lostToken ?? undefined);
        expect(old.status === 401, `the lost backend's token got status ${old.status}`);
        await window.loadURL(`${origin}/`);
        const status = await window.webContents.executeJavaScript(`fetch("/api/health", { cache: "no-store" }).then((response) => response.status)`);
        expect(status === 200, `the window's request got status ${status}`);
      } },
    ], { deadlineMs: SMOKE_DEADLINE_MS, log: (line) => console.log(line) });
    console.log(result.ok ? "smoke: all checks passed" : `smoke: failed at "${result.failed}"`);
    return result.ok ? 0 : 1;
  } finally {
    await squatter?.close();
    for (const target of [window, stale]) if (!target.isDestroyed()) target.destroy();
  }
}
