import { BrowserWindow, type Session, screen, shell } from "electron";
import { allowNavigation, allowRequest, externalUrl, headersToSend, isRetryRequest } from "./guards.js";
import { restoreBounds, type WindowBounds } from "./preferences.js";

// The one window: the dashboard from the backend's origin, sandboxed, with nothing reachable outside that origin
// except the local error page and https links, which open in the system browser.

/** Every request this session makes goes only where `allowRequest` lets it, asked again at each stage that can still
 * cancel it, with the origin as it is then: once the backend is gone (`origin` null, or another backend's), a page it
 * served can no longer send anything to its port, even a request that passed the first stage while it ran. Only
 * requests to the live backend's origin carry its token. The headers stage is the last one before the request leaves;
 * past it (onSendHeaders) nothing can be cancelled, and the response stage can only keep an answer from the page. */
export function guardRequests(session: Session, origin: () => string | null, token: () => string | null, errorPage: string) {
  const refused = (url: string) => !allowRequest(url, origin(), errorPage);
  session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: refused(details.url) }));
  session.webRequest.onBeforeSendHeaders((details, callback) => callback(headersToSend(details.url, details.requestHeaders, origin(), token(), errorPage)));
  session.webRequest.onHeadersReceived((details, callback) => callback({ cancel: refused(details.url) }));
}

/** Denies every permission (camera, notifications from the page, clipboard reads and the rest) and every check. */
export function denyPermissions(session: Session) {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
}

export interface WindowOptions {
  preload: string;
  icon?: string;
  bounds: WindowBounds | null;
  errorPage: string;
  origin: () => string | null;
  onRetry: () => void;
}

export function createWindow(options: WindowOptions): BrowserWindow {
  const workAreas = screen.getAllDisplays().map((display) => display.workArea);
  const window = new BrowserWindow({
    ...restoreBounds(options.bounds, workAreas), minWidth: 640, minHeight: 480, show: false, title: "Saldo", autoHideMenuBar: true,
    ...(options.icon ? { icon: options.icon } : {}),
    webPreferences: { preload: options.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false },
  });
  window.setMenu(null);
  const contents = window.webContents;
  const open = (url: string) => { const target = externalUrl(url); if (target) void shell.openExternal(target); };
  contents.setWindowOpenHandler(({ url }) => { open(url); return { action: "deny" }; });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  // A link the user follows off the dashboard opens in the browser; a redirect off it is only refused.
  const guard = (event: { preventDefault(): void }, url: string, followed: boolean) => {
    if (isRetryRequest(url, options.errorPage)) { event.preventDefault(); options.onRetry(); return; }
    if (allowNavigation(url, options.origin(), options.errorPage)) return;
    event.preventDefault();
    if (followed) open(url);
  };
  contents.on("will-navigate", (event) => guard(event, event.url, true));
  contents.on("will-redirect", (event) => guard(event, event.url, false));
  return window;
}
