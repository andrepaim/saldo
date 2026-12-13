import fs from "node:fs";
import http from "node:http";
import { BrowserWindow, nativeImage, session } from "electron";
import type { Backend } from "./backend-host.js";
import { allowRequest, backendOrigin, restartingPage, TOKEN_HEADER } from "./guards.js";
import { expect, runChecks } from "./smoke-checks.js";
import { createWindow, guardRequests } from "./window.js";

// `--smoke`: starts the real backend against an empty ledger in a temporary SALDO_HOME and checks, with no one at
// the keyboard, the pieces most likely to break once packaged. One line per check; the exit code says whether all
// passed. Main has already pointed userData and SALDO_HOME at a temporary directory.

export const SMOKE_DEADLINE_MS = 90_000;
/** What the dashboard rendered, read in the page from the hooks it marks its setup screen, its main view and its
 * start failure with: the names of those present, joined by "+", so two at once show. Empty while it has rendered
 * none of these. */
const RENDERED = `["start-failed", "setup", "dashboard"].filter((name) => document.querySelector('[data-testid="saldo-' + name + '"]') !== null).join("+")`;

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
  /** The origin main's request guard lets through now: null once the backend's process is gone. */
  liveOrigin: () => string | null;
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

// After terminating the backend, fetch's pool may still have a connection
// to the old process. The probe must open a fresh socket to the new listener.
function probeListener(origin: string) {
  return new Promise<string>((resolve, reject) => {
    http.get(`${origin}/probe`, { agent: false, signal: AbortSignal.timeout(10_000) }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve(body));
    }).on("error", reject);
  });
}

/** A window in a session of its own, guarded as main guards its session, except that the first stage holds the one
 * request marked `?in-flight` after letting it through: it can be released once its backend is gone, as a request
 * the backend's death caught between two stages would be. */
function inFlightWindow(options: SmokeOptions) {
  const own = session.fromPartition(`saldo-smoke-in-flight-${process.pid}`);
  guardRequests(own, options.liveOrigin, options.backend.token, options.errorPage);
  let held: (allowed: boolean) => void = () => {};
  const holding = new Promise<boolean>((resolve) => { held = resolve; });
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  own.webRequest.onBeforeRequest((details, callback) => {
    const allowed = allowRequest(details.url, options.liveOrigin(), options.errorPage);
    if (!details.url.endsWith("?in-flight")) return callback({ cancel: !allowed });
    held(allowed);
    void released.then(() => callback({ cancel: !allowed }));
  });
  const window = new BrowserWindow({ show: false, webPreferences: { session: own, contextIsolation: true, sandbox: true, nodeIntegration: false } });
  return { window, holding, release };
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
  const flight = inFlightWindow(options);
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
      // the first-run setup screen, which is what an empty ledger without keys must open on: the dashboard here would
      // mean setup was skipped.
      { name: "window opens on first-run setup", run: async () => {
        await window.loadURL(`${origin}/`);
        const rendered: string = await until(() => window.webContents.executeJavaScript(RENDERED), (seen: string) => seen !== "", 30_000);
        expect(rendered !== "", "the dashboard rendered nothing within 30 s");
        expect(!rendered.includes("start-failed"), "the dashboard could not start: it shows \"Saldo could not start\"");
        expect(!rendered.includes("dashboard"), `an empty profile opened on the dashboard, not on first-run setup (it shows ${rendered})`);
        expect(rendered === "setup", `the window shows ${rendered}, not first-run setup`);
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
        // A page of the backend's origin with no script of its own, so it makes no request but the one held below.
        await flight.window.loadURL(`${origin}/api/health`);
        const inFlight = flight.window.webContents.executeJavaScript(`fetch("/api/settings/pluggy?in-flight", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientSecret: "smoke-in-flight-canary" }) })
          .then((response) => "got " + response.status, () => "cancelled")`)
          .catch((error: unknown) => `renderer error: ${String(error)}`);
        expect(await flight.holding, "the request to hold was refused while the backend ran");
        const lostOrigin = origin;
        const pid = options.backend.pid();
        expect(pid, "the backend has no process");
        lostToken = options.backend.token();
        const lost = options.backendLost();
        process.kill(pid, "SIGKILL");
        await lost;
        squatter = await squat(Number(new URL(lostOrigin).port));
        expect(await probeListener(lostOrigin) === "listening", "the port's new listener does not answer");
        flight.release();
        const held = await inFlight;
        expect(held === "cancelled", `the request already on its way when the backend was lost was not cancelled: ${held}`);
        const outcome = await stale.webContents.executeJavaScript(`fetch("/api/settings/pluggy", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientSecret: "smoke-canary" }) })
          .then((response) => location.origin + " got " + response.status, () => location.origin + " cancelled")`);
        expect(outcome === `${lostOrigin} cancelled`, `the page's request was not cancelled: ${outcome}`);
        expect(squatter.seen.length === 1 && !squatter.seen.some((line) => line.includes("canary")), `the port's new listener saw ${JSON.stringify(squatter.seen)}`);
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
    flight.release();
    for (const target of [window, stale, flight.window]) if (!target.isDestroyed()) target.destroy();
  }
}
