import fs from "node:fs";
import { nativeImage } from "electron";
import type { Backend } from "./backend-host.js";
import { backendOrigin, TOKEN_HEADER } from "./guards.js";
import { expect, runChecks } from "./smoke-checks.js";
import { createWindow } from "./window.js";

// `--smoke`: starts the real backend against an empty ledger in a temporary SALDO_HOME and checks, with no one at
// the keyboard, the pieces most likely to break once packaged. One line per check; the exit code says whether all
// passed. Main has already pointed userData and SALDO_HOME at a temporary directory.

export const SMOKE_DEADLINE_MS = 90_000;
/** The heading of the dashboard's first-run setup screen (packages/web/frontend/src/SetupPage.tsx). */
const SETUP_HEADING = "Welcome to Saldo";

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
}

export async function runSmoke(options: SmokeOptions): Promise<number> {
  let origin = "";
  const get = (route: string, token?: string) => fetch(`${origin}${route}`, { headers: token ? { [TOKEN_HEADER]: token } : {}, signal: AbortSignal.timeout(10_000) });
  const window = createWindow({ preload: options.preload, bounds: null, errorPage: options.errorPage, origin: () => origin || null, onRetry: () => {} });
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
      // the first-run setup screen an empty ledger without keys opens on.
      { name: "window renders the dashboard", run: async () => {
        await window.loadURL(`${origin}/`);
        const rendered = await until(() => window.webContents.executeJavaScript(`document.querySelector("#root h1")?.textContent ?? ""`), (text) => text === SETUP_HEADING, 30_000);
        expect(rendered === SETUP_HEADING, `the setup screen did not render (heading ${JSON.stringify(rendered)})`);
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
    ], { deadlineMs: SMOKE_DEADLINE_MS, log: (line) => console.log(line) });
    console.log(result.ok ? "smoke: all checks passed" : `smoke: failed at "${result.failed}"`);
    return result.ok ? 0 : 1;
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}
