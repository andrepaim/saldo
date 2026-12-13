import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Page, Route } from "@playwright/test";

// A fake desktop host for the dashboard. The e2e server is plain `saldo serve`, which has no host routes, so every
// /api/host, /api/settings/*, /api/sync* and /api/assistant* request is answered here; the rest still reach the
// seeded server, except /api/meta when a spec gives `meta` to stand for a ledger that holds nothing. Each request is recorded so a spec can check exactly what the page sent.

type SyncSchedule = { kind: "off" } | { kind: "interval"; hours: 6 | 12 | 24 };
export type SyncStatus = {
  configured: boolean; running: boolean; lastRun: { at: string; ok: boolean; error?: string; kind?: "credentials" | "item" | "network" | "busy" | "other"; counts?: Record<string, number> } | null;
  lastSuccessAt: string | null; nextRunAt: string | null; schedule: SyncSchedule;
};
export type Account = {
  connected: boolean; busy: boolean; label: string | null; models: Array<{ id: string; label: string }>; model: string | null; message: string | null;
  canDisconnect?: boolean; connectionId?: string | null;
};
type Recorded = { method: string; path: string; body: unknown };
type Reply = { status?: number; json?: unknown; sse?: string } | "continue";

export const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export function syncStatus(overrides: Partial<SyncStatus> = {}): SyncStatus {
  return { configured: true, running: false, lastRun: { at: minutesAgo(5), ok: true }, lastSuccessAt: minutesAgo(5), nextRunAt: new Date(Date.now() + 5 * 3_600_000).toISOString(), schedule: { kind: "interval", hours: 24 }, ...overrides };
}

export const MODELS = [{ id: "invented-model-a", label: "Invented Model A" }, { id: "invented-model-b", label: "Invented Model B" }];
export const connectedAccount = (overrides: Partial<Account> = {}): Account => ({ connected: true, busy: false, label: "someone@example.test", models: MODELS, model: MODELS[0].id, message: null,
  canDisconnect: true, connectionId: "invented-connection-1", ...overrides });
export const signedOut = (overrides: Partial<Account> = {}): Account => ({ connected: false, busy: false, label: null, models: [], model: null, message: null, canDisconnect: false, connectionId: null, ...overrides });

/** An SSE body: one `data:` line per event, plus a comment line a server may send to keep the connection open. */
export const sse = (events: unknown[]) => `: open\n\n${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}`;

export type HostMock = {
  version: string; assistant: boolean; startAtLogin: boolean | null; sync: SyncStatus;
  pluggy: { configured: boolean; clientIdHint: string | null; itemIds: string[] };
  account: Account;
  /** What /api/meta answers; unset, the seeded server answers, and its ledger holds data. */
  meta?: { lastSyncedAt: string | null; itemCount: number };
  requests: Recorded[];
  /** Overrides, consulted before the default behaviour of each route. */
  on: Partial<Record<string, (body: any, mock: HostMock) => Reply | Promise<Reply>>>;
  sent: (method: string, path: string) => Recorded[];
};

export async function mockDesktopHost(page: Page, initial: Partial<Omit<HostMock, "requests" | "on" | "sent">> & { on?: HostMock["on"] } = {}): Promise<HostMock> {
  const mock: HostMock = {
    version: "0.9.0-invented", assistant: true, startAtLogin: false, sync: syncStatus(),
    pluggy: { configured: true, clientIdHint: "a1b2", itemIds: ["invented-item-1"] }, account: signedOut(),
    requests: [], on: {}, ...initial,
    sent: (method, path) => mock.requests.filter((item) => item.method === method && item.path === path),
  };
  const answer = async (route: Route, reply: Reply) => {
    if (reply === "continue") return route.fallback();
    if (reply.sse !== undefined) return route.fulfill({ status: reply.status ?? 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store" }, body: reply.sse });
    return route.fulfill({ status: reply.status ?? 200, json: reply.json ?? {} });
  };
  const forbidden = { error: "Forbidden: state-changing requests must send the X-Saldo-Request header", code: "FORBIDDEN" };
  await page.route(/\/api\/(host|settings|sync|assistant)(\/|$|\?)/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    let body: unknown = null;
    try { body = request.postDataJSON(); } catch { body = request.postData(); }
    mock.requests.push({ method, path, body });
    // The real server refuses a state change without this header, so the fake does too.
    if (method !== "GET" && request.headers()["x-saldo-request"] !== "1") return route.fulfill({ status: 403, json: forbidden });
    const key = `${method} ${path}`;
    const override = mock.on[key];
    if (override) return answer(route, await override(body, mock));
    return answer(route, defaults(key, body, mock));
  });
  await page.route(/\/api\/meta(\?|$)/, (route) => mock.meta ? route.fulfill({ json: mock.meta }) : route.fallback());
  return mock;
}

function defaults(key: string, body: any, mock: HostMock): Reply {
  switch (key) {
    case "GET /api/host": return { json: { desktop: true, version: mock.version, features: { assistant: mock.assistant }, sync: mock.sync, startAtLogin: mock.startAtLogin } };
    case "GET /api/settings/pluggy": return { json: mock.pluggy };
    case "PUT /api/settings/pluggy":
      mock.pluggy = { configured: true, clientIdHint: body.clientId ? String(body.clientId).slice(-4) : mock.pluggy.clientIdHint, itemIds: body.itemIds };
      mock.sync = { ...mock.sync, configured: true };
      return { json: mock.pluggy };
    case "DELETE /api/settings/pluggy":
      mock.pluggy = { configured: false, clientIdHint: null, itemIds: [] };
      mock.sync = { ...mock.sync, configured: false, nextRunAt: null };
      return { json: mock.pluggy };
    case "POST /api/settings/pluggy/test": return { json: { ok: true, items: (body?.itemIds ?? mock.pluggy.itemIds).length } };
    case "PUT /api/settings/start-at-login": mock.startAtLogin = body.on; return { json: { startAtLogin: body.on } };
    case "GET /api/sync": return { json: mock.sync };
    // The run is accepted at once and reported through GET /api/sync; this one has ended before the page asks.
    case "POST /api/sync/run":
      mock.sync = { ...mock.sync, running: false, lastRun: { at: new Date().toISOString(), ok: true }, lastSuccessAt: new Date().toISOString() };
      return { status: 202, json: mock.sync };
    case "PUT /api/sync/schedule":
      mock.sync = { ...mock.sync, schedule: body, nextRunAt: body.kind === "off" ? null : new Date(Date.now() + body.hours * 3_600_000).toISOString() };
      return { json: mock.sync };
    case "GET /api/assistant": return { json: mock.account };
    case "POST /api/assistant/connect": mock.account = { ...mock.account, busy: true, message: "Finish signing in in your browser." }; return { json: mock.account };
    case "POST /api/assistant/cancel-connect": mock.account = { ...mock.account, busy: false, message: null }; return { json: mock.account };
    case "POST /api/assistant/disconnect": mock.account = signedOut({ message: "Disconnected from ChatGPT." }); return { json: mock.account };
    case "POST /api/assistant/model": mock.account = { ...mock.account, model: body.id }; return { json: mock.account };
    case "POST /api/assistant/turns": return { sse: sse([{ type: "text", delta: "Invented answer." }, { type: "done" }]) };
    case "POST /api/assistant/proposals/sweep": return { json: { ok: true } };
  }
  return { status: 404, json: { error: "Not found" } };
}

/** A real streaming endpoint for the chat turn, so a spec can send events one at a time and see the page render
 * them as they arrive, and can tell when the page closes the request. Route fulfilment can only send a whole body. */
export async function streamingTurns(page: Page) {
  let response: http.ServerResponse | null = null;
  let opened: () => void = () => undefined;
  let openedPromise = new Promise<void>((resolve) => { opened = resolve; });
  const state = { closed: false, bodies: [] as unknown[] };
  const server = http.createServer((request, res) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      state.bodies.push(JSON.parse(raw || "null"));
      state.closed = false;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(": open\n\n");
      res.on("close", () => { state.closed = true; });
      response = res;
      opened();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/turns`;
  await page.route("**/api/assistant/turns", (route) => route.continue({ url }));
  return {
    url, state,
    /** Waits for the page to open the next turn. */
    opened: async () => { await openedPromise; openedPromise = new Promise<void>((resolve) => { opened = resolve; }); },
    send: (event: unknown) => { response?.write(`data: ${JSON.stringify(event)}\n\n`); },
    end: () => { response?.end(); },
    close: () => new Promise<void>((resolve) => { response?.destroy(); server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
