import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it, mock } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance, InjectOptions } from "fastify";
import { createApp } from "../src/app.js";
import { openEngineDatabase } from "@saldo/engine/database";
import { PLUGGY_SECRET } from "@saldo/core/sync-service";
import { createChangeBatch } from "@saldo/core/changes";
import { SaldoError } from "@saldo/core/errors";
import { ASSISTANT_ROUTES, fakeHost, HOST_ROUTES, INVENTED_CLIENT_ID, INVENTED_SECRET, INVENTED_TOKEN, readEvents, registeredRoutes } from "./host-fakes.js";

// The routes the plain `saldo serve` API registers. A host adds routes; it never changes these.
const PLAIN_ROUTES = ["DELETE /api/plan/assignments/:transactionId", "DELETE /api/plan/ignored/:transactionId", "DELETE /api/plan/lines/:id",
  "DELETE /api/plan/project-assignments/:transactionId", "DELETE /api/transactions/:id/override", "GET /api/activity", "GET /api/cards", "GET /api/cards/:id",
  "GET /api/cards/spending", "GET /api/categories", "GET /api/change-batches", "GET /api/change-batches/:id", "GET /api/classification/review",
  "GET /api/flexible-spending", "GET /api/flows", "GET /api/flows/transactions", "GET /api/health", "GET /api/meta", "GET /api/plan", "GET /api/transactions/:id", "PATCH /api/plan/lines/:id",
  "PATCH /api/transactions/:id", "POST /api/categories", "POST /api/change-batches", "POST /api/change-batches/:id/apply", "POST /api/change-batches/:id/discard",
  "POST /api/change-batches/:id/undo", "POST /api/classification/jobs", "POST /api/classification/proposals/:id/review", "POST /api/classification/reviews/:id/undo",
  "POST /api/plan/assignments", "POST /api/plan/ignored", "POST /api/plan/lines", "POST /api/plan/project-assignments"];

const auth = { "x-saldo-token": INVENTED_TOKEN, "x-saldo-request": "1" };
type Method = "GET" | "POST" | "PUT" | "DELETE";
const request = (app: FastifyInstance, method: Method, url: string, payload?: InjectOptions["payload"], headers: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...auth, ...headers }, ...(payload === undefined ? {} : { payload }) });
const routesOf = async (app: FastifyInstance) => { await app.ready(); return registeredRoutes(app.printRoutes({ commonPrefix: false })); };

describe("host routes: registration", () => {
  let db: Database.Database;
  before(() => { db = openEngineDatabase(":memory:"); });
  after(() => db.close());

  it("leaves the plain API exactly as it was when no host is given", async () => {
    const app = await createApp({ db, frontend: false });
    try {
      assert.deepEqual(await routesOf(app), [...PLAIN_ROUTES].sort());
      for (const route of [...HOST_ROUTES, ...ASSISTANT_ROUTES]) {
        const [method, url] = route.split(" ") as [Method, string];
        assert.equal((await app.inject({ method, url, headers: { "x-saldo-request": "1" } })).statusCode, 404, route);
      }
      // No token is asked for.
      const health = await app.inject({ method: "GET", url: "/api/health" });
      assert.equal(health.statusCode, 200);
      assert.equal(health.headers["cache-control"], "no-store");
    } finally { await app.close(); }
  });

  it("adds the host routes, and the assistant routes only when the host has an assistant", async () => {
    const full = await createApp({ db, frontend: false, host: fakeHost().host });
    const withoutAssistant = await createApp({ db, frontend: false, host: fakeHost({ assistant: undefined }).host });
    try {
      assert.deepEqual(await routesOf(full), [...PLAIN_ROUTES, ...HOST_ROUTES, ...ASSISTANT_ROUTES].sort());
      assert.deepEqual(await routesOf(withoutAssistant), [...PLAIN_ROUTES, ...HOST_ROUTES].sort());
      assert.equal((await request(withoutAssistant, "GET", "/api/assistant")).statusCode, 404);
      assert.equal((await request(withoutAssistant, "POST", "/api/assistant/turns", { history: [], question: "Invented?" })).statusCode, 404);
    } finally { await full.close(); await withoutAssistant.close(); }
  });
});

describe("host routes", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let fakes: ReturnType<typeof fakeHost>;
  before(() => { db = openEngineDatabase(":memory:"); });
  after(() => db.close());
  const build = async (overrides: Parameters<typeof fakeHost>[0] = {}) => {
    fakes = fakeHost(overrides);
    app = await createApp({ db, frontend: false, host: fakes.host });
  };
  afterEach(async () => { await app?.close(); });

  it("GET /api/host describes the host", async () => {
    await build();
    const response = await request(app, "GET", "/api/host");
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.json(), { desktop: true, version: "0.1.0-invented", features: { assistant: true }, sync: await fakes.sync.service.status(), startAtLogin: false });
    await app.close();
    await build({ shell: undefined, assistant: undefined });
    const bare = (await request(app, "GET", "/api/host")).json();
    assert.deepEqual([bare.version, bare.features, bare.startAtLogin], ["unknown", { assistant: false }, null]);
  });

  it("limits host discovery and credential tests separately after authentication", async () => {
    await build();
    for (let i = 0; i < 30; i++) {
      assert.equal((await request(app, "GET", "/api/host")).statusCode, 200);
    }
    const blocked = await request(app, "GET", "/api/host");
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    assert.equal(blocked.headers["cache-control"], "no-store");
    assert.equal((await app.inject({ method: "GET", url: "/api/host" })).statusCode, 401);
    const testKeys = () => request(app, "POST", "/api/settings/pluggy/test", { clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET });
    for (let i = 0; i < 10; i++) assert.equal((await testKeys()).statusCode, 200);
    assert.equal((await testKeys()).statusCode, 429);
    assert.equal(fakes.sync.calls.tests.length, 10);
    assert.equal((await request(app, "GET", "/api/sync")).statusCode, 200);
  });

  it("stores Pluggy access and shows only a hint of the client ID", async () => {
    await build();
    assert.deepEqual((await request(app, "GET", "/api/settings/pluggy")).json(), { configured: false, clientIdHint: null, itemIds: [] });
    const saved = await request(app, "PUT", "/api/settings/pluggy", { clientId: ` ${INVENTED_CLIENT_ID} `, clientSecret: INVENTED_SECRET, itemIds: ["item-a", " item-b ", "item-a", ""] });
    assert.equal(saved.statusCode, 200);
    const view = { configured: true, clientIdHint: "7b2e", itemIds: ["item-a", "item-b"] };
    assert.deepEqual(saved.json(), view);
    assert.deepEqual(JSON.parse(await fakes.secrets.get(PLUGGY_SECRET) ?? "null"), { clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: ["item-a", "item-b"] });
    assert.deepEqual((await request(app, "GET", "/api/settings/pluggy")).json(), view);

    // A list pasted into a text field, and an omitted or empty secret keeping the stored one.
    for (const clientSecret of [undefined, "", "   "]) {
      const pasted = await request(app, "PUT", "/api/settings/pluggy", { clientId: "invented-client-9999", ...(clientSecret === undefined ? {} : { clientSecret }), itemIds: "item-c,item-d\r\nitem-e\n\n" });
      assert.deepEqual(pasted.json(), { configured: true, clientIdHint: "9999", itemIds: ["item-c", "item-d", "item-e"] });
      assert.equal(JSON.parse(await fakes.secrets.get(PLUGGY_SECRET) ?? "{}").clientSecret, INVENTED_SECRET);
    }

    // The page only ever sees the hint, so an omitted or empty client ID keeps the stored one too.
    for (const clientId of [undefined, "", "   "]) {
      const items = await request(app, "PUT", "/api/settings/pluggy", { ...(clientId === undefined ? {} : { clientId }), itemIds: ["item-f"] });
      assert.deepEqual(items.json(), { configured: true, clientIdHint: "9999", itemIds: ["item-f"] });
      assert.deepEqual(JSON.parse(await fakes.secrets.get(PLUGGY_SECRET) ?? "{}"), { clientId: "invented-client-9999", clientSecret: INVENTED_SECRET, itemIds: ["item-f"] });
    }

    assert.deepEqual((await request(app, "DELETE", "/api/settings/pluggy")).json(), { configured: false, clientIdHint: null, itemIds: [] });
    assert.equal(await fakes.secrets.get(PLUGGY_SECRET), null);
    // Forgetting what is not stored is not an error.
    assert.equal((await request(app, "DELETE", "/api/settings/pluggy")).statusCode, 200);
  });

  it("refuses Pluggy access it could not use", async () => {
    await build();
    const refused = async (body: unknown, error?: string) => {
      const response = await request(app, "PUT", "/api/settings/pluggy", body as InjectOptions["payload"]);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      if (error) assert.deepEqual([response.json().error, response.json().code], [error, "VALIDATION_ERROR"]);
    };
    await refused({ clientId: INVENTED_CLIENT_ID, itemIds: ["item-a"] }, "Enter the Client Secret.");
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: "", itemIds: ["item-a"] }, "Enter the Client Secret.");
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: [] }, "Enter at least one Item ID.");
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: " , \n" }, "Enter at least one Item ID.");
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: "item a" }, "Invalid item ID in Item IDs (contains whitespace)");
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: ["your-item-id"] }, "Replace the example value in Item IDs");
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: Array.from({ length: 101 }, (_, index) => `item-${index}`).join("\n") }, "Enter at most 100 Item IDs.");
    // With nothing stored, first-run setup needs all three.
    await refused({ clientId: "", clientSecret: INVENTED_SECRET, itemIds: ["item-a"] }, "Enter the Client ID.");
    await refused({ clientSecret: INVENTED_SECRET, itemIds: ["item-a"] }, "Enter the Client ID.");
    await refused({ itemIds: ["item-a"] });
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET });
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: [7] });
    await refused({ clientId: INVENTED_CLIENT_ID, clientSecret: 42, itemIds: ["item-a"] });
    assert.equal(await fakes.secrets.get(PLUGGY_SECRET), null);
  });

  it("treats a stored value it cannot read as not configured", async () => {
    await build();
    await fakes.secrets.set(PLUGGY_SECRET, `{"clientId":"x","clientSecret":"${INVENTED_SECRET}"`);
    const response = await request(app, "GET", "/api/settings/pluggy");
    assert.deepEqual(response.json(), { configured: false, clientIdHint: null, itemIds: [] });
    assert.equal((await request(app, "PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, itemIds: ["item-a"] })).statusCode, 400);
  });

  it("tests a connection with supplied values, falling back to the stored ones", async () => {
    await build();
    const test = (body?: object) => request(app, "POST", "/api/settings/pluggy/test", body);
    const nothing = await test({});
    assert.deepEqual([nothing.statusCode, nothing.json().error], [400, "Enter the Client ID and Client Secret first."]);
    assert.equal((await test()).statusCode, 400);
    assert.deepEqual((await test({ clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: "item-a\nitem-b" })).json(), { ok: true, items: 2 });
    assert.deepEqual(fakes.sync.calls.tests.at(-1), { clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: ["item-a", "item-b"] });
    // Nothing is stored by a test.
    assert.equal(await fakes.secrets.get(PLUGGY_SECRET), null);

    await request(app, "PUT", "/api/settings/pluggy", { clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: ["item-a"] });
    assert.deepEqual((await test()).json(), { ok: true, items: 1 });
    assert.deepEqual(fakes.sync.calls.tests.at(-1), { clientId: INVENTED_CLIENT_ID, clientSecret: INVENTED_SECRET, itemIds: ["item-a"] });
    await test({ clientId: "invented-client-other", clientSecret: "", itemIds: [] });
    assert.deepEqual(fakes.sync.calls.tests.at(-1), { clientId: "invented-client-other", clientSecret: INVENTED_SECRET, itemIds: [] });
    // A failed check is the service's answer, passed on as it is.
    const failed = await test({ clientSecret: "invented-wrong-secret" });
    assert.deepEqual([failed.statusCode, failed.json()], [200, { ok: false, error: "Pluggy did not accept these keys." }]);
    assert.equal((await test({ itemIds: "item a" })).statusCode, 400);
    assert.equal((await test({ clientId: 5 })).statusCode, 400);
  });

  it("turns start at login on and off, and answers 404 without a shell", async () => {
    await build();
    assert.deepEqual((await request(app, "PUT", "/api/settings/start-at-login", { on: true })).json(), { startAtLogin: true });
    assert.equal((await request(app, "GET", "/api/host")).json().startAtLogin, true);
    assert.deepEqual((await request(app, "PUT", "/api/settings/start-at-login", { on: false })).json(), { startAtLogin: false });
    for (const body of [{}, { on: "yes" }, { on: 1 }]) assert.equal((await request(app, "PUT", "/api/settings/start-at-login", body)).statusCode, 400);
    await app.close();
    await build({ shell: undefined });
    const missing = await request(app, "PUT", "/api/settings/start-at-login", { on: true });
    assert.deepEqual([missing.statusCode, missing.json().code], [404, "NOT_FOUND"]);
  });

  it("reports sync status, starts a run without waiting for it, and sets the schedule", async () => {
    await build();
    assert.deepEqual((await request(app, "GET", "/api/sync")).json(), await fakes.sync.service.status());
    const started = await request(app, "POST", "/api/sync/run");
    assert.deepEqual([started.statusCode, started.json().running], [202, true]);
    assert.equal(fakes.sync.calls.runs, 1);
    // The run fails after the answer went out; the failure shows in the status and does not escape as an unhandled rejection.
    fakes.sync.end(new SaldoError("UNEXPECTED_ERROR", "Invented failure"));
    await new Promise((resolve) => setImmediate(resolve));
    const after = (await request(app, "GET", "/api/sync")).json();
    assert.deepEqual([after.running, after.lastRun.ok], [false, false]);
    assert.equal((await request(app, "POST", "/api/sync/run")).statusCode, 202);
    fakes.sync.end();

    for (const schedule of [{ kind: "off" }, { kind: "interval", hours: 6 }, { kind: "interval", hours: 12 }, { kind: "interval", hours: 24 }]) {
      const response = await request(app, "PUT", "/api/sync/schedule", schedule);
      assert.deepEqual([response.statusCode, response.json().schedule], [200, schedule]);
    }
    for (const schedule of [{}, { kind: "interval", hours: 3 }, { kind: "interval" }, { kind: "weekly" }, { kind: "off", hours: 6 }, { kind: "interval", hours: "6" }]) {
      assert.equal((await request(app, "PUT", "/api/sync/schedule", schedule)).statusCode, 400, JSON.stringify(schedule));
    }
    assert.equal(fakes.sync.calls.schedules.length, 4);
  });

  it("answers a run that fails to start with the status all the same", async () => {
    await build({ sync: { ...fakeHost().sync.service, runNow: () => { throw new Error("Invented synchronous failure"); } } });
    assert.equal((await request(app, "POST", "/api/sync/run")).statusCode, 202);
  });

  it("drives the assistant account", async () => {
    await build();
    assert.deepEqual((await request(app, "GET", "/api/assistant")).json(), await fakes.assistant.service.account());
    assert.equal((await request(app, "POST", "/api/assistant/connect")).json().busy, true);
    assert.equal((await request(app, "POST", "/api/assistant/cancel-connect")).json().busy, false);
    assert.equal((await request(app, "POST", "/api/assistant/model", { id: "invented-model-b" })).json().model, "invented-model-b");
    assert.equal((await request(app, "POST", "/api/assistant/disconnect")).json().connected, false);
    for (const body of [{}, { id: "" }, { id: 3 }]) assert.equal((await request(app, "POST", "/api/assistant/model", body)).statusCode, 400);
    const unknown = await request(app, "POST", "/api/assistant/model", { id: "invented-model-z" });
    assert.deepEqual([unknown.statusCode, unknown.json().error], [400, "That model is not available."]);
  });

  it("passes the account's Disconnect offer and connection ID to the page unchanged", async () => {
    await build();
    for (const account of [{ connected: false, canDisconnect: true, connectionId: null }, { connected: true, label: "someone@example.test", canDisconnect: true, connectionId: "invented-connection-1" }]) {
      fakes.assistant.setAccount(account);
      for (const route of ["GET /api/assistant", "POST /api/assistant/cancel-connect"]) {
        const [method, url] = route.split(" ") as [Method, string];
        assert.deepEqual((await request(app, method, url)).json(), await fakes.assistant.service.account(), route);
      }
      const shown = (await request(app, "GET", "/api/assistant")).json();
      assert.deepEqual([shown.connected, shown.canDisconnect, shown.connectionId], [account.connected, account.canDisconnect, account.connectionId]);
    }
  });

  it("asks for the request marker on every host mutation", async () => {
    await build();
    for (const route of [...HOST_ROUTES, ...ASSISTANT_ROUTES].filter((route) => !route.startsWith("GET "))) {
      const [method, url] = route.split(" ") as [Method, string];
      const response = await app.inject({ method, url, headers: { "x-saldo-token": INVENTED_TOKEN }, payload: {} });
      assert.equal(response.statusCode, 403, route);
    }
    assert.equal(fakes.sync.calls.runs, 0);
  });
});

describe("host routes: chat turns", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let fakes: ReturnType<typeof fakeHost>;
  before(async () => {
    db = openEngineDatabase(":memory:");
    fakes = fakeHost();
    app = await createApp({ db, frontend: false, host: fakes.host });
  });
  after(async () => { await app.close(); db.close(); });
  const turn = (payload: object) => request(app, "POST", "/api/assistant/turns", payload);

  it("streams each event as one data line and ends after done", async () => {
    fakes.assistant.state.script = async function* () {
      yield { type: "tool", name: "invented_tool", status: "started" };
      yield { type: "tool", name: "invented_tool", status: "done" };
      yield { type: "text", delta: "Line one\nline \"two\"" };
      yield { type: "done" };
      yield { type: "text", delta: "never sent" };
    };
    const response = await turn({ history: [{ role: "user", text: "Earlier?" }, { role: "assistant", text: "Earlier answer." }], question: "  How much on groceries?  ", connectionId: "invented-connection-1" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "text/event-stream; charset=utf-8");
    assert.equal(response.headers["cache-control"], "no-store");
    const { events, rest } = readEvents(response.body);
    assert.deepEqual(rest, []);
    assert.deepEqual(events, [{ type: "tool", name: "invented_tool", status: "started" }, { type: "tool", name: "invented_tool", status: "done" },
      { type: "text", delta: "Line one\nline \"two\"" }, { type: "done" }]);
    assert.match(response.body, /^data: \{"type":"tool".*\}\n\n/);
    const seen = fakes.assistant.turns.at(-1);
    assert.deepEqual([seen?.question, seen?.history], ["How much on groceries?", [{ role: "user", text: "Earlier?" }, { role: "assistant", text: "Earlier answer." }]]);
    assert.equal(seen?.signal.aborted, false);
    // History may be left out on the first question.
    assert.equal((await turn({ question: "First?" })).statusCode, 200);
  });

  it("streams a proposal as its ID alone, which the page reads, applies and undoes through the ledger's own routes", async () => {
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item-p', '{}', '2026-08-20')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at) VALUES ('bank-p', 'item-p', 'BANK', 'CHECKING_ACCOUNT', 'Everyday Checking', 100, 'BRL', '{}', '2026-08-20')").run();
    db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name, transaction_type, status, payment_data_json, raw_json, synced_at)
      VALUES ('t-p', 'bank-p', '2026-08-09T12:00:00.000Z', 'MERCADO INVENTADO', -12.5, 'BRL', 'Uncategorized', 'DEBIT', 'POSTED', '{}', '{}', '2026-08-20')`).run();
    // The assistant drafts in the ledger and reports the draft's ID; the fake stands in for that.
    const draft = createChangeBatch(db, { title: "Invented proposal", source: "advisor", createCategories: ["Invented Groceries"], changes: [{ transactionId: "t-p", category: "Invented Groceries" }] });
    fakes.assistant.state.script = async function* () {
      yield { type: "tool", name: "propose_corrections", status: "started" };
      yield { type: "tool", name: "propose_corrections", status: "done" };
      yield { type: "proposal", batchId: draft.id };
      yield { type: "done" };
    };
    const { events } = readEvents((await turn({ question: "Categorize my August?" })).body);
    assert.deepEqual(events.slice(2), [{ type: "proposal", batchId: draft.id }, { type: "done" }]);
    const category = () => (db.prepare("SELECT effective_category AS category FROM classified_transactions WHERE id = 't-p'").get() as { category: string }).category;
    const shown = JSON.parse((await request(app, "GET", `/api/change-batches/${draft.id}`)).body);
    assert.deepEqual([shown.status, shown.source, shown.createdCategories, shown.pendingCategories, shown.items[0].preview.description, shown.items[0].preview.currency], ["draft", "advisor", ["Invented Groceries"], ["Invented Groceries"], "MERCADO INVENTADO", "BRL"]);
    assert.equal(category(), "Uncategorized");
    assert.equal(JSON.parse((await request(app, "POST", `/api/change-batches/${draft.id}/apply`)).body).status, "applied");
    assert.equal(category(), "Invented Groceries");
    // A refused decision says why in the ledger's words.
    const again = await request(app, "POST", `/api/change-batches/${draft.id}/discard`);
    assert.deepEqual([again.statusCode, JSON.parse(again.body).error], [409, "Only draft batches can be discarded; this batch is applied."]);
    assert.equal(JSON.parse((await request(app, "POST", `/api/change-batches/${draft.id}/undo`)).body).status, "undone");
    assert.equal(category(), "Uncategorized");
  });

  it("hands the proposals the page shows and the turn's number to the assistant, and sweeps up to a turn on request with the same rules", async () => {
    const shown = ["0b7e1c2a-1111-4c3d-8e9f-000000000001", "0b7e1c2a-1111-4c3d-8e9f-000000000002"];
    assert.equal((await turn({ history: [], question: "Invented?", turn: 7, openProposals: shown })).statusCode, 200);
    assert.deepEqual([fakes.assistant.turns.at(-1)?.turn, fakes.assistant.turns.at(-1)?.openProposals], [7, shown]);
    assert.equal((await turn({ history: [], question: "Invented?" })).statusCode, 200);
    assert.deepEqual([fakes.assistant.turns.at(-1)?.turn, fakes.assistant.turns.at(-1)?.openProposals], [undefined, undefined]);
    const sweep = (payload: unknown, headers?: Record<string, string>) => request(app, "POST", "/api/assistant/proposals/sweep", payload as InjectOptions["payload"], headers);
    const response = await sweep({ openProposals: shown, through: 7 });
    assert.deepEqual([response.statusCode, response.json()], [200, { ok: true }]);
    assert.equal((await sweep({ openProposals: [], through: Number.MAX_SAFE_INTEGER })).statusCode, 200);
    assert.deepEqual(fakes.assistant.sweeps, [{ openProposals: shown, through: 7 }, { openProposals: [], through: Number.MAX_SAFE_INTEGER }]);
    const turnsBefore = fakes.assistant.turns.length;
    for (const openProposals of ["0b7e1c2a", [7], [""], ["../batch"], ["x".repeat(65)], Array.from({ length: 101 }, (_, index) => `invented-${index}`), null]) {
      assert.equal((await turn({ history: [], question: "Invented?", turn: 8, openProposals })).statusCode, 400, JSON.stringify(openProposals)?.slice(0, 30));
      assert.equal((await sweep({ openProposals, through: 8 })).statusCode, 400, JSON.stringify(openProposals)?.slice(0, 30));
    }
    // A turn number, and a sweep's `through`, is a positive safe integer and nothing else.
    for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "8", null, [8]]) {
      assert.equal((await turn({ history: [], question: "Invented?", turn: number, openProposals: [] })).statusCode, 400, String(number));
      assert.equal((await sweep({ openProposals: [], through: number })).statusCode, 400, String(number));
    }
    assert.equal((await sweep({})).statusCode, 400);
    assert.equal((await sweep({ openProposals: [] })).statusCode, 400);
    assert.equal((await sweep({ openProposals: [], through: 8, apply: true })).statusCode, 400);
    // A state change like any other: refused without the page's marker.
    assert.equal((await app.inject({ method: "POST", url: "/api/assistant/proposals/sweep", headers: { "x-saldo-token": INVENTED_TOKEN }, payload: { openProposals: [], through: 8 } })).statusCode, 403);
    assert.equal(fakes.assistant.turns.length, turnsBefore);
    assert.equal(fakes.assistant.sweeps.length, 2);
  });

  it("hands the connection ID of the conversation to the assistant, and refuses one that is not a bounded string", async () => {
    assert.equal((await turn({ history: [], question: "Invented?", connectionId: "invented-connection-1" })).statusCode, 200);
    assert.equal(fakes.assistant.turns.at(-1)?.connectionId, "invented-connection-1");
    assert.equal((await turn({ history: [], question: "Invented?" })).statusCode, 200);
    assert.equal(fakes.assistant.turns.at(-1)?.connectionId, undefined);
    const before = fakes.assistant.turns.length;
    for (const connectionId of [7, null, "", "x".repeat(201), ["invented-connection-1"]]) assert.equal((await turn({ history: [], question: "Invented?", connectionId })).statusCode, 400, JSON.stringify(connectionId)?.slice(0, 20));
    assert.equal(fakes.assistant.turns.length, before);
    // A conversation's later question must say which account it began under: only a first question may leave it out.
    const unbound = "This conversation cannot continue. Start a new chat.";
    for (const body of [{ history: [{ role: "user", text: "Earlier?" }], question: "Invented?" }, { history: [{ role: "assistant", text: "Earlier answer." }], question: "Invented?" },
      { history: [{ role: "user", text: "" }], question: "Invented?" }, { history: [{ role: "user", text: "Earlier?" }], question: "Invented?", connectionId: undefined }]) {
      const response = await turn(body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.deepEqual(response.json(), { error: unbound, code: "VALIDATION_ERROR" });
    }
    assert.equal(fakes.assistant.turns.length, before);
    assert.equal((await turn({ question: "Invented?" })).statusCode, 200, "a first question without history needs none");
    assert.equal(fakes.assistant.turns.at(-1)?.connectionId, undefined);
    assert.equal((await turn({ history: [{ role: "user", text: "Earlier?" }], question: "Invented?", connectionId: "invented-connection-1" })).statusCode, 200);
    assert.equal(fakes.assistant.turns.at(-1)?.connectionId, "invented-connection-1");
    // The assistant's refusal for another account reaches the page as it is.
    const changed = { type: "error", code: "not_connected", message: "The ChatGPT account changed. Start a new chat." } as const;
    fakes.assistant.state.script = async function* () { yield changed; };
    assert.deepEqual(readEvents((await turn({ history: [], question: "Invented?", connectionId: "invented-connection-2" })).body).events, [changed]);
  });

  it("ends the stream after an error event", async () => {
    fakes.assistant.state.script = async function* () {
      yield { type: "text", delta: "Partial" };
      yield { type: "error", code: "quota", message: "Your plan's limit was reached." };
      yield { type: "done" };
    };
    assert.deepEqual(readEvents((await turn({ history: [], question: "Invented?" })).body).events,
      [{ type: "text", delta: "Partial" }, { type: "error", code: "quota", message: "Your plan's limit was reached." }]);
  });

  it("turns a failure or an early end into a final error event", async () => {
    fakes.assistant.state.script = async function* () { yield { type: "text", delta: "Partial" }; throw new Error("Invented failure"); };
    const failed = await turn({ history: [], question: "Invented?" });
    assert.equal(failed.statusCode, 200);
    assert.deepEqual(readEvents(failed.body).events, [{ type: "text", delta: "Partial" }, { type: "error", code: "internal", message: "Something went wrong while answering. Try again." }]);
    fakes.assistant.state.script = () => { throw new Error("Invented synchronous failure"); };
    assert.deepEqual(readEvents((await turn({ history: [], question: "Invented?" })).body).events, [{ type: "error", code: "internal", message: "Something went wrong while answering. Try again." }]);
    fakes.assistant.state.script = async function* () { yield { type: "text", delta: "Partial" }; };
    assert.deepEqual(readEvents((await turn({ history: [], question: "Invented?" })).body).events.at(-1), { type: "error", code: "internal", message: "The answer stopped before it was finished. Try again." });
  });

  it("refuses a bad body as JSON before any event", async () => {
    const before = fakes.assistant.turns.length;
    const long = "x".repeat(50_000);
    for (const [body, error] of [
      [{}, "Invalid request"], [{ question: "" }, "Invalid request"], [{ question: "   " }, "Invalid request"], [{ question: 7 }, "Invalid request"],
      [{ question: "x".repeat(4_001) }, "Invalid request"], [{ question: "Invented?", history: "earlier" }, "Invalid request"],
      [{ question: "Invented?", history: [{ role: "system", text: "Invented" }] }, "Invalid request"],
      [{ question: "Invented?", history: Array.from({ length: 51 }, () => ({ role: "user", text: "Invented" })) }, "This conversation is too long to continue. Start a new one."],
      [{ question: "Invented?", history: Array.from({ length: 5 }, () => ({ role: "assistant", text: long })), connectionId: "invented-connection-1" }, "This conversation is too long to continue. Start a new one."],
    ] as const) {
      const response = await turn(body);
      assert.equal(response.statusCode, 400, JSON.stringify(body).slice(0, 80));
      assert.match(String(response.headers["content-type"]), /^application\/json/);
      assert.equal(response.json().error, error);
    }
    assert.equal((await turn({ question: "x".repeat(4_000), history: Array.from({ length: 4 }, () => ({ role: "assistant", text: long })), connectionId: "invented-connection-1" })).statusCode, 200);
    assert.equal(fakes.assistant.turns.length, before + 1);
    const tooLarge = await app.inject({ method: "POST", url: "/api/assistant/turns", headers: { ...auth, "content-type": "application/json" }, payload: JSON.stringify({ question: "Invented?", history: [], padding: "x".repeat(3 * 1024 * 1024) }) });
    assert.equal(tooLarge.statusCode, 413);
  });

  it("keeps the stream alive with a comment while the model is silent", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      let release!: () => void, started!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const running = new Promise<void>((resolve) => { started = resolve; });
      fakes.assistant.state.script = async function* () { started(); await waiting; yield { type: "text", delta: "Late" }; yield { type: "done" }; };
      const pending = turn({ history: [], question: "Invented?" });
      await running;
      mock.timers.tick(15_000);
      mock.timers.tick(15_000);
      release();
      const body = (await pending).body;
      assert.deepEqual(readEvents(body).comments, [": keep-alive", ": keep-alive"]);
      assert.deepEqual(readEvents(body).events, [{ type: "text", delta: "Late" }, { type: "done" }]);
    } finally { mock.timers.reset(); }
  });

  it("cancels the turn when the client goes away", async () => {
    let aborted!: () => void;
    const cancelled = new Promise<void>((resolve) => { aborted = resolve; });
    fakes.assistant.state.script = async function* ({ signal }) {
      signal.addEventListener("abort", () => aborted());
      yield { type: "text", delta: "First" };
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      yield { type: "text", delta: "After the client left" };
    };
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const first = await new Promise<string>((resolve, reject) => {
      const client = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/assistant/turns", headers: { ...auth, host: `127.0.0.1:${port}`, "content-type": "application/json" } }, (response) => {
        response.setEncoding("utf8");
        response.once("data", (chunk: string) => { client.destroy(); resolve(chunk); });
      });
      client.on("error", (error) => { if (!client.destroyed) reject(error); });
      client.end(JSON.stringify({ history: [], question: "Invented?" }));
    });
    assert.equal(first, 'data: {"type":"text","delta":"First"}\n\n');
    await cancelled;
    assert.equal(fakes.assistant.turns.at(-1)?.signal.aborted, true);
  });
});

describe("host routes: chat turns through the assistant service", () => {
  // A ChatGPT account saved before connections had IDs: it has a registration and tokens, and no connectionId.
  const saved = { version: 1, hostId: "urn:uuid:00000000-0000-4000-8000-00000000000a", clientId: "oaiapp_invented", subject: "subject-invented", label: "someone@example.test",
    accessToken: "invented-access", refreshToken: "invented-refresh", expiresAt: Date.now() + 3_600_000, scopes: ["openid", "chatgpt.tokens.use.direct"],
    models: [{ id: "invented-model-a", label: "Model A" }], model: "invented-model-a" };
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Invented answer.", annotations: [] }] };
  const stream = [{ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Invented answer." },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [message] } }].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

  it("gives an account saved without a connection ID one, and needs it for any question with history", async () => {
    const { createAssistantService, CHATGPT_SECRET } = await import("@saldo/assistant/service");
    const { memorySecretStore } = await import("@saldo/core/secrets");
    const secrets = memorySecretStore({ [CHATGPT_SECRET]: JSON.stringify(saved) });
    let sent = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      if (!String(url).endsWith("/v1/responses")) throw new Error(`unexpected request to ${String(url)}`);
      sent++;
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const assistant = createAssistantService({ secrets, capabilities: [], context: () => { throw new Error("no ledger here"); }, openExternal: async () => undefined, fetchImpl });
    const db = openEngineDatabase(":memory:");
    const app = await createApp({ db, frontend: false, host: fakeHost({ assistant }).host });
    try {
      const account = (await request(app, "GET", "/api/assistant")).json();
      assert.equal(account.connected, true);
      assert.match(account.connectionId, /^[0-9a-f-]{36}$/);
      assert.equal(JSON.parse((await secrets.get(CHATGPT_SECRET)) ?? "{}").connectionId, account.connectionId, "kept, so it survives a restart");
      const history = [{ role: "user", text: "Earlier?" }, { role: "assistant", text: "Earlier answer." }];
      const refused = await request(app, "POST", "/api/assistant/turns", { history, question: "And now?" });
      assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "This conversation cannot continue. Start a new chat.", code: "VALIDATION_ERROR" }]);
      assert.equal(sent, 0);
      for (const body of [{ history: [], question: "First?" }, { history, question: "And now?", connectionId: account.connectionId }]) {
        const response = await request(app, "POST", "/api/assistant/turns", body);
        assert.deepEqual(readEvents(response.body).events, [{ type: "text", delta: "Invented answer." }, { type: "done" }], JSON.stringify(body));
      }
      assert.equal(sent, 2);
      const other = await request(app, "POST", "/api/assistant/turns", { history, question: "And now?", connectionId: "invented-other-connection" });
      assert.deepEqual(readEvents(other.body).events, [{ type: "error", code: "not_connected", message: "The ChatGPT account changed. Start a new chat." }]);
      assert.equal(sent, 2);
    } finally { await app.close(); db.close(); }
  });
});
