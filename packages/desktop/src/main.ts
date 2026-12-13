import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, type BrowserWindow, dialog, Notification, net, powerMonitor, safeStorage, session, shell, utilityProcess } from "electron";
import type { SyncStatus } from "@saldo/core/sync-service";
import { createBackend } from "./backend-host.js";
import { removeAfterExit } from "./cleanup.js";
import { backendOrigin, externalUrl, localPage, pageToShow } from "./guards.js";
import { HIDDEN_FLAG, loginArguments } from "./login-item.js";
import { createPreferences, parsePreferences } from "./preferences.js";
import type { MainMethods } from "./protocol.js";
import { createRestartPolicy } from "./restart-policy.js";
import { type Handlers, PublicError } from "./rpc.js";
import { runSmoke, SMOKE_DEADLINE_MS } from "./smoke.js";
import { portToRemember } from "./stable-port.js";
import { type BackendState, trayModel } from "./sync-view.js";
import { windowsUpdates } from "./updates.js";
import { createTray } from "./tray.js";
import { createVault, plaintextAllowed } from "./vault.js";
import { createWindow, denyPermissions, guardRequests } from "./window.js";

// Main: the window, the tray, start at login, notifications, power events, the secret vault and the backend's
// lifecycle. The ledger and the web app live in the backend (backend.ts); this process never opens the ledger.

/** The Windows identity notifications and the taskbar group under; the installer's shortcut must carry the same. */
const APP_ID = "app.saldo.desktop";
const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const asset = (file: string) => path.join(app.getAppPath(), "assets", file);

if (process.argv.includes("--version-check")) {
  // Proves the built main loads inside Electron: prints the version and quits before any window or process exists.
  console.log(app.getVersion());
  app.exit(0);
} else {
  start();
}

function start() {
  const smoke = process.argv.includes("--smoke");
  const hidden = process.argv.includes(HIDDEN_FLAG);
  // A smoke run never touches the real profile or ledger: both live in a temporary directory it removes at the end.
  const scratch = smoke ? fs.mkdtempSync(path.join(os.tmpdir(), "saldo-desktop-smoke-")) : undefined;
  // The ledger, vault and preferences go as the process exits; Chromium writes its own profile files into userData
  // later still, so a detached remover takes the rest once this process has ended. On Windows the files Chromium
  // still holds open make the removal here fail, and it must not throw: an exception while exiting would raise
  // Electron's error dialog, which keeps a run with no one at the keyboard alive until it is killed.
  if (scratch) {
    process.on("exit", () => {
      removeAfterExit(scratch);
      try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* the remover takes what is left */ }
    });
    // No dialog in a self-test: an uncaught exception is a failure, reported on stdout, with the exit code.
    process.on("uncaughtException", (error) => { console.log(`FAIL uncaught exception: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); app.exit(1); });
  }
  app.setName("Saldo");
  app.setPath("userData", scratch ? path.join(scratch, "user-data") : path.join(app.getPath("appData"), "Saldo"));
  if (process.platform === "win32") app.setAppUserModelId(APP_ID);
  // The lock is per userData, so a smoke run does not collide with a running Saldo.
  if (!app.requestSingleInstanceLock()) { app.exit(0); return; }

  const userData = app.getPath("userData");
  const env = { ...process.env };
  if (scratch) {
    for (const name of Object.keys(env)) if (name.startsWith("SALDO_") || name.startsWith("FINANCE_")) delete env[name];
    env.SALDO_HOME = path.join(scratch, "saldo-home");
  }
  const prefs = createPreferences(path.join(userData, "preferences.json"));
  const vault = createVault({
    directory: userData, encryption: safeStorage, allowPlaintext: plaintextAllowed(app.isPackaged, process.env),
    // Without a keyring Linux falls back to a fixed, built-in key, which hides nothing.
    weak: () => process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text",
  });
  const errorPage = pathToFileURL(asset("error.html")).href;
  const restarts = createRestartPolicy();
  let origin: string | null = null;
  let state: BackendState = { kind: "starting" };
  let lastStatus: SyncStatus | null = null;
  let window: BrowserWindow | undefined;
  let tray: ReturnType<typeof createTray> | undefined;
  let quitting = false;
  let shownOnce = false;
  /** Settles once the window has left the page of a backend that was lost; a new backend's origin waits for it. */
  let retiring: Promise<void> = Promise.resolve();
  let loading: { target: BrowserWindow; url: string; done: Promise<void> } | undefined;
  /** Smoke runs only: told when a backend is lost. */
  const losses: Array<() => void> = [];

  const savePrefs = (patch: Parameters<typeof prefs.update>[0]) => {
    try { prefs.update(patch); } catch (error) { console.error("saldo: could not save preferences:", error); }
  };
  const saveBounds = (target: BrowserWindow) => {
    if (!target.isDestroyed() && !target.isMinimized()) savePrefs({ windowBounds: { ...target.getNormalBounds(), maximized: target.isMaximized() } });
  };
  const refreshTray = () => tray?.update(trayModel(state, new Date()));
  // The last notification is kept referenced: one that is garbage collected loses its click handler on Windows.
  let notice: Notification | undefined;
  const notify = (title: string, body: string) => {
    if (smoke || !Notification.isSupported()) return;
    notice = new Notification({ title, body });
    notice.on("click", showWindow);
    notice.show();
  };
  const loginOptions = () => ({ path: process.execPath, args: loginArguments(app.isPackaged, app.getAppPath()) });
  const secretName = (name: unknown) => {
    if (typeof name !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(name)) throw new PublicError("That secret name is not valid.", "INVALID");
    return name;
  };

  const handlers: Handlers<MainMethods> = {
    "secrets.get": ({ name }) => vault.get(secretName(name)),
    "secrets.set": async ({ name, value }) => {
      if (typeof value !== "string" || value.length > 1024 * 1024) throw new PublicError("That value cannot be stored.", "INVALID");
      await vault.set(secretName(name), value);
      return null;
    },
    "secrets.delete": async ({ name }) => { await vault.delete(secretName(name)); return null; },
    "schedule.get": () => prefs.value.syncSchedule,
    "schedule.set": ({ schedule }) => {
      const valid = parsePreferences({ syncSchedule: schedule }).syncSchedule;
      if (!valid) throw new PublicError("That sync schedule is not one Saldo offers.", "INVALID");
      try { prefs.update({ syncSchedule: valid }); } catch { throw new PublicError("Saldo could not save the schedule. Try again.", "PREFERENCES_WRITE_FAILED"); }
      return null;
    },
    "shell.openExternal": async ({ url }) => {
      const target = typeof url === "string" ? externalUrl(url) : null;
      if (!target) throw new PublicError("Saldo opens only secure (https) web addresses in your browser.", "INVALID_URL");
      await shell.openExternal(target);
      return null;
    },
    // A smoke run reports and changes nothing, so it never registers the test binary to start at login.
    "shell.startAtLogin": () => !smoke && app.getLoginItemSettings(loginOptions()).openAtLogin,
    "shell.setStartAtLogin": ({ on }) => {
      if (smoke) return false;
      app.setLoginItemSettings({ ...loginOptions(), openAtLogin: on === true });
      return app.getLoginItemSettings(loginOptions()).openAtLogin;
    },
    "shell.notify": ({ title, body }) => { notify(String(title).slice(0, 120), String(body).slice(0, 500)); return null; },
  };

  const backend = createBackend({
    // A smoke run listens on any free port, so it never meets a running Saldo's.
    modulePath: here("./backend.js"), fork: (...args) => utilityProcess.fork(...args), env, version: app.getVersion(), smoke, handlers, port: () => smoke ? null : prefs.value.port,
    output: smoke ? { stderr: process.stderr } : { stdout: process.stdout, stderr: process.stderr },
    onStatus: (status) => { lastStatus = status; if (state.kind === "ready") state = { kind: "ready", status }; refreshTray(); },
    onCrash: (code) => {
      console.error(`saldo: the background service stopped unexpectedly (code ${code})`);
      const restart = !smoke && restarts.onCrash(Date.now()) === "restart";
      // The page the lost backend served goes at once, before any replacement exists: left up, it could still send a
      // settings save or a chat question, and the request filter is all that would stop it.
      origin = null;
      state = restart ? { kind: "starting" } : { kind: "stopped" };
      refreshTray();
      if (window && !window.isDestroyed()) retiring = load(window);
      for (const notify of losses.splice(0)) notify();
      if (smoke) return;
      if (restart) void boot();
      else showError();
    },
  });

  function ensureWindow(): BrowserWindow {
    if (window && !window.isDestroyed()) return window;
    const created = createWindow({ preload: here("./preload.cjs"), bounds: prefs.value.windowBounds, errorPage, origin: () => origin, onRetry: retry });
    let timer: ReturnType<typeof setTimeout> | undefined;
    for (const event of ["resize", "move", "maximize", "unmaximize"] as const) created.on(event as "resize", () => { clearTimeout(timer); timer = setTimeout(() => saveBounds(created), 500); });
    created.on("close", (event) => {
      saveBounds(created);
      if (quitting) return;
      event.preventDefault();
      // Without a tray there is no way back to a hidden window, so closing it quits.
      if (!tray) { void quit(); return; }
      created.hide();
      if (!prefs.value.trayNoticeShown) {
        savePrefs({ trayNoticeShown: true });
        notify("Saldo is still running", "It keeps your accounts up to date from the tray. To close it, choose Quit from the tray icon.");
      }
    });
    // Windows log-off and shutdown end the session without before-quit.
    created.on("session-end", () => { void quit(); });
    // A page can close the window outright (window.close()), without the close event above; the next showWindow
    // builds a new one.
    created.on("closed", () => { if (window === created) window = undefined; });
    return window = created;
  }

  /** Loads what `target` should show now; a load already on its way there is not started again. A window that cannot
   * leave a page of a lost backend is destroyed instead, and comes back through showWindow if it was on screen. */
  function load(target: BrowserWindow): Promise<void> {
    const wanted = pageToShow(target.webContents.getURL(), { origin, stopped: state.kind === "stopped", errorPage });
    if (!wanted) return Promise.resolve();
    if (loading?.target === target && loading.url === wanted) return loading.done;
    const done: Promise<void> = target.loadURL(wanted).catch((error) => {
      console.error("saldo: the window did not load:", error);
      if (origin || target.isDestroyed() || localPage(target.webContents.getURL(), errorPage)) return;
      const visible = target.isVisible();
      target.destroy();
      if (visible && !quitting) showWindow();
    }).finally(() => { if (loading?.done === done) loading = undefined; });
    loading = { target, url: wanted, done };
    return done;
  }

  /** The window, created when there is none (a page can close it), loading what it should show now. */
  function present(): BrowserWindow {
    const target = ensureWindow();
    void load(target);
    return target;
  }

  function showWindow() {
    const target = present();
    if (!shownOnce && prefs.value.windowBounds?.maximized) target.maximize();
    shownOnce = true;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  }

  function showError() {
    origin = null;
    state = { kind: "stopped" };
    refreshTray();
    showWindow();
  }

  async function boot() {
    state = { kind: "starting" };
    refreshTray();
    // The new backend may listen on the port the lost one had, so it starts only once no page of the lost one is left
    // to use it; nothing else loads into the window meanwhile.
    await retiring;
    try {
      const port = await backend.start();
      origin = backendOrigin(port);
      const remember = portToRemember(prefs.value.port, port);
      if (remember !== null) savePrefs({ port: remember });
    } catch (error) {
      console.error("saldo: the background service did not start:", error);
      showError();
      return;
    }
    state = { kind: "ready", status: lastStatus };
    refreshTray();
    present();
  }

  function retry() {
    restarts.reset();
    void backend.stop().then(boot);
  }

  let stopped = false;
  async function quit() {
    if (quitting) return;
    quitting = true;
    if (window && !window.isDestroyed()) { saveBounds(window); window.destroy(); }
    await backend.stop().catch(() => {});
    tray?.destroy();
    stopped = true;
    app.quit();
  }

  app.on("second-instance", showWindow);
  app.on("window-all-closed", () => { /* the tray keeps the app running */ });
  app.on("before-quit", (event) => { if (!stopped) { event.preventDefault(); void quit(); } });

  app.whenReady().then(async () => {
    denyPermissions(session.defaultSession);
    // The origin counts only while its process exists: the OS knows of an exit before main hears of it.
    const liveOrigin = () => origin !== null && backend.alive() ? origin : null;
    guardRequests(session.defaultSession, liveOrigin, backend.token, errorPage);
    if (smoke) {
      // The runner ends a check that hangs; this ends a run whose cleanup hangs as well.
      setTimeout(() => { console.log("FAIL deadline: the smoke run did not end"); app.exit(1); }, SMOKE_DEADLINE_MS + 20_000);
      const code = await runSmoke({
        backend, errorPage, liveOrigin, trayIcons: trayIcons(), ledgerFile: path.join(env.SALDO_HOME ?? "", "finance.db"), preload: here("./preload.cjs"),
        setOrigin: (value) => { origin = value; }, adopt: (target) => { window = target; },
        backendLost: () => new Promise((resolve) => losses.push(resolve)), retired: () => retiring,
      });
      await backend.stop().catch(() => {});
      stopped = true;
      app.exit(code);
      return;
    }
    const update = app.isPackaged && process.platform === "win32" ? windowsUpdates({
      current: app.getVersion(), assets: asset(""), userData,
      canInstall: () => !quitting && state.kind === "ready" && lastStatus?.running === false,
      confirm: async (version) => (await dialog.showMessageBox({
        type: "question", title: "Saldo update", message: `Saldo ${version} is ready to install.`,
        detail: "Save any changes first. Saldo will close and reopen after the update.",
        buttons: ["Install and restart", "Later"], cancelId: 1, defaultId: 1,
      })).response === 0,
    }) : null;
    const check = async (manual: boolean) => {
      if (!update || quitting || (!manual && !prefs.value.automaticUpdates)) return;
      try {
        const result = await update();
        if (result === "installing") await quit();
        else if (manual && result !== "later" && !quitting) {
          await dialog.showMessageBox({ message: result === "current" ? "Saldo is up to date." : "Saldo is busy. Try again after the current operation finishes." });
        }
      } catch {
        // Never surface command output or private release metadata.
        const message = "Could not check or verify the update. Check your connection and GitHub CLI sign-in for andrepaim/saldo.";
        if (manual && !quitting) dialog.showErrorBox("Saldo update", message);
        else if (!quitting) notify("Saldo app update", message);
      }
    };
    const updates = update ? {
      enabled: () => prefs.value.automaticUpdates,
      check: () => { void check(true); },
      toggle: () => {
        try {
          prefs.update({ automaticUpdates: !prefs.value.automaticUpdates });
        } catch {
          dialog.showErrorBox("Saldo update", "Could not save the setting. The previous automatic download preference is still active.");
          return;
        }
        refreshTray();
        if (prefs.value.automaticUpdates) void check(false);
      },
    } : undefined;
    try {
      tray = createTray(trayIcons(), { updates, open: showWindow, syncNow: () => { void backend.peer()?.call("sync.runNow", null).catch(() => {}); }, quit: () => { void quit(); } });
    } catch (error) { console.error("saldo: no tray icon:", error); }
    refreshTray();
    setInterval(refreshTray, 60_000).unref();
    powerMonitor.on("resume", () => backend.peer()?.emit("wake", { reason: "resume" }));
    powerMonitor.on("shutdown", () => { void quit(); });
    // Electron has no event for the network coming back, so main looks every half minute.
    let online = net.isOnline();
    setInterval(() => {
      const now = net.isOnline();
      if (now && !online) backend.peer()?.emit("wake", { reason: "online" });
      online = now;
    }, 30_000).unref();
    const target = ensureWindow();
    // A login start (--hidden) stays in the tray; a crash or a failed start always shows the window.
    if (!hidden || !tray) target.once("ready-to-show", showWindow);
    await boot();
    if (update && tray) {
      void check(false);
      setInterval(() => { void check(false); }, 24 * 60 * 60 * 1000).unref();
    }
  }, (error) => { console.error("saldo: could not start:", error); app.exit(1); });
}

function trayIcons() {
  return { normal: asset("tray.png"), attention: asset("tray-attention.png") };
}
