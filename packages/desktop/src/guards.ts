// The rules the window lives by, as pure functions of URLs so they are tested without Electron.

/** The header the backend checks on every /api request; main adds it to the window's requests only. */
export const TOKEN_HEADER = "X-Saldo-Token";

function parse(url: string): URL | null {
  try { return new URL(url); } catch { return null; }
}

/** The backend's origin, `http://127.0.0.1:<port>`. */
export const backendOrigin = (port: number) => `http://127.0.0.1:${port}`;

/** True for a URL on exactly the backend's origin: same scheme, host and port, and no credentials. */
export function onBackend(url: string, origin: string | null): boolean {
  const target = parse(url);
  return !!origin && !!target && target.origin === origin && !target.username && !target.password;
}

/** Whether a request gets the token. Only the backend's own origin: never another port on this machine, a
 * look-alike host name, or anything the dashboard links to. */
export const attachToken = (url: string, origin: string | null) => onBackend(url, origin);

/** The window may navigate only within the backend, or to the local error page when the backend is down. */
export function allowNavigation(url: string, origin: string | null, errorPage: string): boolean {
  return onBackend(url, origin) || localPage(url, errorPage);
}

/** The error page in its other state, saying the background service is starting again; it needs no backend. */
export const restartingPage = (errorPage: string) => `${errorPage}#restarting`;

/** True for the local error page, in any of its states (`#restarting`, `?retry`). */
export const localPage = (url: string, errorPage: string) => stripQuery(url) === errorPage;

const stripQuery = (url: string) => url.split(/[?#]/)[0];

/** Whether the window may make a request at all: to the running backend's origin, the local error page, a data: or
 * blob: URL, which the renderer answers itself, or the developer tools' own pages. Anything else is cancelled before it leaves, above all a request
 * from a page of a backend that is gone to its old port, where another program may be listening by now. */
export function allowRequest(url: string, origin: string | null, errorPage: string): boolean {
  return allowNavigation(url, origin, errorPage) || /^(data|blob|devtools):/i.test(url);
}

/** The answer to a request's headers, the last moment it can still be cancelled before anything of it leaves: the
 * same rule as `allowRequest`, asked again with the origin as it is now (a request can pass the first check while the
 * backend runs and get here after it is gone), and the token only on the backend's own origin. */
export function headersToSend(url: string, headers: Record<string, string>, origin: string | null, token: string | null, errorPage: string): { cancel: true } | { requestHeaders: Record<string, string> } {
  if (!allowRequest(url, origin, errorPage)) return { cancel: true };
  return { requestHeaders: token && attachToken(url, origin) ? { ...headers, [TOKEN_HEADER]: token } : headers };
}

/** What the window should show instead of `loaded`, or null when it already does: the dashboard while a backend runs,
 * the error page once main gave up on it, and while one starts, the restarting page in place of anything a backend
 * served (a new, empty window shows nothing until the backend is ready). */
export function pageToShow(loaded: string, now: { origin: string | null; stopped: boolean; errorPage: string }): string | null {
  if (now.origin) return onBackend(loaded, now.origin) ? null : `${now.origin}/`;
  if (now.stopped) return loaded === now.errorPage ? null : now.errorPage;
  return !loaded || localPage(loaded, now.errorPage) ? null : restartingPage(now.errorPage);
}

/** The error page's "Try again" button submits the page to itself with `?retry`. */
export function isRetryRequest(url: string, errorPage: string): boolean {
  return stripQuery(url) === errorPage && parse(url)?.searchParams.has("retry") === true;
}

/** The URL to hand to the system browser, or null: only https, and never one with credentials in it. */
export function externalUrl(url: string): string | null {
  const target = parse(url);
  if (!target || target.protocol !== "https:" || target.username || target.password || !target.hostname) return null;
  return target.toString();
}

/** The window's answer to a request for a new window (a `target="_blank"` link, such as a chat source) or a link the
 * user followed off the dashboard: an https URL without credentials goes to `openExternal`, anything else nowhere, and
 * no window ever opens. */
export function openOutside(url: string, openExternal: (url: string) => void): { action: "deny" } {
  const target = externalUrl(url);
  if (target) openExternal(target);
  return { action: "deny" };
}
