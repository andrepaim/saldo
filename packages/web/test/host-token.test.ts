import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { fakeHost, INVENTED_TOKEN, registeredRoutes } from "./host-fakes.js";

// With a per-launch token, the loopback port answers nobody but the window the host launched: another local user or
// process that finds the port must not read or change the ledger through it.

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-host-token-"));
process.env.SALDO_HOME = workDir;
const { webConfig } = await import("../src/config.js");
const { createApp } = await import("../src/app.js");
const { openEngineDatabase } = await import("@saldo/engine/database");
const { createCategory } = await import("@saldo/core/categories");

const frontend = path.join(workDir, "frontend");
fs.mkdirSync(frontend);
fs.writeFileSync(path.join(frontend, "index.html"), "<!doctype html><title>Invented</title>\n");
webConfig.frontendPath = frontend;

const marker = { "x-saldo-request": "1" };
const token = { "x-saldo-token": INVENTED_TOKEN };

/** What a response reveals, without the parts that change on every request. */
const shape = (response: LightMyRequestResponse) => {
  const { date: _date, ...headers } = response.headers;
  return { statusCode: response.statusCode, headers, body: response.body };
};

describe("per-launch API token", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let fakes: ReturnType<typeof fakeHost>;
  let routes: string[];
  before(async () => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('txn', 'bank', '2026-08-01', 'Invented Bakery', -20, 'Shopping', 'DEBIT', 'POSTED', '{}', '2026-08-01')").run();
    createCategory(db, "Shopping", "imported"); createCategory(db, "Groceries");
    fakes = fakeHost();
    app = await createApp({ db, host: fakes.host });
    await app.ready();
    routes = registeredRoutes(app.printRoutes({ commonPrefix: false })).filter((route) => route.includes(" /api/"));
  });
  after(async () => {
    await app.close(); db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const requestFor = (route: string): InjectOptions => {
    const [method, pattern] = route.split(" ") as [NonNullable<InjectOptions["method"]>, string];
    return { method, url: pattern.replace(/:\w+/g, "txn"), ...(method === "GET" || method === "DELETE" ? {} : { payload: {} }) };
  };

  it("refuses every API route, the plain ones and the host's, without the token", async () => {
    assert.ok(routes.length > 40 && routes.includes("PATCH /api/transactions/:id") && routes.includes("POST /api/assistant/turns"), routes.join(", "));
    for (const route of routes) {
      const options = requestFor(route);
      const response = await app.inject({ ...options, headers: marker });
      assert.deepEqual([response.statusCode, response.json()], [401, { error: "Unauthorized" }], route);
      assert.equal(response.headers["cache-control"], "no-store", route);
      // HEAD is answered the same way, with no body.
      if (options.method === "GET") assert.equal((await app.inject({ ...options, method: "HEAD", headers: marker })).statusCode, 401, route);
    }
    // No handler ran.
    assert.deepEqual([fakes.sync.calls.runs, fakes.sync.calls.tests.length, fakes.sync.calls.schedules.length, fakes.assistant.turns.length], [0, 0, 0, 0]);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM change_batches").get() as { count: number }).count, 0);
  });

  it("refuses API paths no route matches, so they reveal nothing", async () => {
    for (const url of ["/api/", "/api", "/api/invented-missing", "/api/transactions/txn/invented", "/API/health", "/%61pi/health", "/api%2Fhealth", "//api/health", "/api;x", "/api?x=1"]) {
      for (const method of ["GET", "POST", "OPTIONS"] as const) {
        const response = await app.inject({ method, url, headers: marker });
        assert.deepEqual([response.statusCode, response.body], [401, '{"error":"Unauthorized"}'], `${method} ${url}`);
      }
    }
    // With the token the router decides as before: a missing API path is a JSON 404, not the dashboard.
    const missing = await app.inject({ method: "GET", url: "/api/invented-missing", headers: token });
    assert.deepEqual([missing.statusCode, missing.json()], [404, { error: "Not found" }]);
    // The router decodes percent escapes; the token is asked for on the route it reaches.
    assert.equal((await app.inject({ method: "GET", url: "/%61pi/transactions/txn" })).statusCode, 401);
  });

  it("answers a path the router refuses, malformed or overlong, through the same checks", async () => {
    const refusals: Record<string, number> = { "/api/transactions/%E0%A4%A": 400, "/api/cards/%zz": 400, "/%61pi/cards/%zz": 400, [`/api/transactions/${"x".repeat(300)}`]: 414 };
    for (const [url, status] of Object.entries(refusals)) {
      for (const method of ["GET", "POST"] as const) {
        const missing = await app.inject({ method, url, headers: marker });
        assert.deepEqual([missing.statusCode, missing.body, missing.headers["cache-control"]], [401, '{"error":"Unauthorized"}', "no-store"], `${method} ${url}`);
        const wrong = await app.inject({ method, url, headers: { ...marker, "x-saldo-token": `${INVENTED_TOKEN}x` } });
        assert.equal(wrong.statusCode, 401, `${method} ${url}`);
      }
      const refused = await app.inject({ method: "GET", url, headers: token });
      // The path is not echoed back.
      assert.deepEqual([refused.statusCode, refused.body, refused.headers["cache-control"]], [status, '{"error":"Invalid request"}', "no-store"], url);
      // The other checks still come first.
      assert.equal((await app.inject({ method: "GET", url, headers: { ...token, host: "rebind.invalid" } })).statusCode, 403, url);
      assert.equal((await app.inject({ method: "POST", url, headers: token })).statusCode, 403, url);
    }
    // Outside the API no token is asked for, and nothing of the path comes back either.
    const page = await app.inject({ method: "GET", url: "/%E0%A4%A" });
    assert.deepEqual([page.statusCode, page.body], [400, '{"error":"Invalid request"}']);
    assert.notEqual(page.headers["cache-control"], "no-store");
  });

  /** One request line written to the socket as is: an HTTP client would rewrite an absolute-form target. */
  const raw = async (target: string, headers: Record<string, string> = {}) => {
    if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as net.AddressInfo;
    return new Promise<{ status: number; head: string; body: string }>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1");
      let data = "";
      socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("no answer")); });
      socket.on("data", (chunk) => { data += chunk; }).on("error", reject).on("close", () => {
        const [head, ...rest] = data.split("\r\n\r\n");
        resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1]), head: head.toLowerCase(), body: rest.join("\r\n\r\n") });
      });
      const lines = Object.entries({ host: `127.0.0.1:${port}`, connection: "close", ...headers }).map(([name, value]) => `${name}: ${value}`);
      socket.write(`GET ${target.replace("PORT", String(port))} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    });
  };

  it("applies the API policy to a malformed target whether it is sent in origin-form or absolute-form", async () => {
    const paths = ["/api/transactions/%E0%A4%A", "/%61pi/cards/%zz"];
    for (const target of [...paths, ...paths.map((item) => `http://127.0.0.1:PORT${item}`), "http://127.0.0.1:PORT/api/transactions/txn", "http://%zz/api/x"]) {
      const missing = await raw(target);
      assert.equal(missing.status, 401, target);
      assert.match(missing.head, /cache-control: no-store/, target);
      assert.equal(missing.body.includes("Unauthorized"), true, target);
      const wrong = await raw(target, { "x-saldo-token": `${INVENTED_TOKEN}x` });
      assert.equal(wrong.status, 401, target);
    }
    for (const target of paths) {
      for (const form of [target, `http://127.0.0.1:PORT${target}`]) {
        const refused = await raw(form, token);
        assert.deepEqual([refused.status, refused.body, /cache-control: no-store/.test(refused.head)], [400, '{"error":"Invalid request"}', true], form);
      }
    }
    // The same targets outside the API still need no token.
    for (const form of ["/%E0%A4%A", "http://127.0.0.1:PORT/%E0%A4%A"]) {
      const page = await raw(form);
      assert.deepEqual([page.status, /no-store/.test(page.head)], [400, false], form);
    }
    // A well-formed absolute-form request is routed as its path says.
    assert.equal((await raw("http://127.0.0.1:PORT/api/transactions/txn", token)).status, 200);
  });

  it("marks every API response no-store however its path is spelled, and leaves the dashboard's files alone", async () => {
    for (const url of ["/api/health", "/%61pi/health", "/%61pi/transactions/txn", "/api%2Fhealth", "/API/health"]) {
      for (const headers of [token, {}]) {
        const response = await app.inject({ method: "GET", url, headers });
        assert.equal(response.headers["cache-control"], "no-store", `${url} ${response.statusCode}`);
      }
    }
    const decoded = await app.inject({ method: "GET", url: "/%61pi/transactions/txn", headers: token });
    assert.deepEqual([decoded.statusCode, decoded.json().description], [200, "Invented Bakery"]);
    for (const url of ["/", "/index.html"]) assert.notEqual((await app.inject({ method: "GET", url })).headers["cache-control"], "no-store", url);
  });

  it("answers a wrong token exactly as it answers a missing one", async () => {
    const reference = shape(await app.inject({ method: "GET", url: "/api/transactions/txn" }));
    assert.equal(reference.statusCode, 401);
    const wrong = [INVENTED_TOKEN.slice(0, -1) + (INVENTED_TOKEN.endsWith("e") ? "f" : "e"), INVENTED_TOKEN.slice(0, -1), `${INVENTED_TOKEN}x`, "", " ",
      ` ${INVENTED_TOKEN}`, INVENTED_TOKEN.toUpperCase(), `${INVENTED_TOKEN}, ${INVENTED_TOKEN}`, "x".repeat(10_000)];
    for (const value of wrong) {
      assert.deepEqual(shape(await app.inject({ method: "GET", url: "/api/transactions/txn", headers: { "x-saldo-token": value } })), reference, JSON.stringify(value).slice(0, 40));
    }
    // A token sent twice is not the token.
    assert.deepEqual(shape(await app.inject({ method: "GET", url: "/api/transactions/txn", headers: { "x-saldo-token": [INVENTED_TOKEN, INVENTED_TOKEN] as unknown as string } })), reference);
    // Nor is the token in another header or in the URL.
    for (const options of [{ headers: { authorization: `Bearer ${INVENTED_TOKEN}` } }, { headers: { cookie: `x-saldo-token=${INVENTED_TOKEN}` } }, { query: { "x-saldo-token": INVENTED_TOKEN } }]) {
      assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn", ...options })).statusCode, 401);
    }
  });

  it("serves every route family with the token, through the existing checks", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn", headers: token })).json().description, "Invented Bakery");
    assert.equal((await app.inject({ method: "GET", url: "/api/activity?search=Bakery", headers: token })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/api/plan?month=2026-08", headers: token })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/api/host", headers: token })).json().desktop, true);
    const edited = await app.inject({ method: "PATCH", url: "/api/transactions/txn", headers: { ...token, ...marker }, payload: { category: "Groceries" } });
    assert.equal(edited.statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: `/api/change-batches/${edited.json().batchId}/undo`, headers: { ...token, ...marker } })).json().status, "undone");
    assert.equal((await app.inject({ method: "PUT", url: "/api/sync/schedule", headers: { ...token, ...marker }, payload: { kind: "off" } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/api/assistant/turns", headers: { ...token, ...marker }, payload: { question: "Invented?" } })).statusCode, 200);

    // The token adds a check; it replaces none.
    assert.equal((await app.inject({ method: "PATCH", url: "/api/transactions/txn", headers: token, payload: { category: "Groceries" } })).statusCode, 403);
    assert.equal((await app.inject({ method: "PUT", url: "/api/sync/schedule", headers: token, payload: { kind: "off" } })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn", headers: { ...token, host: "rebind.invalid" } })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/api/host", headers: { ...token, origin: "http://attacker.invalid" } })).statusCode, 403);
  });

  it("leaves the dashboard's static files alone", async () => {
    for (const url of ["/", "/index.html", "/cards", "/settings/invented"]) {
      const response = await app.inject({ method: "GET", url });
      assert.equal(response.statusCode, 200, url);
      assert.match(response.body, /<title>Invented<\/title>/);
    }
  });

  it("refuses a token too short to protect anything", async () => {
    await assert.rejects(createApp({ db, frontend: false, host: fakeHost({ apiToken: "" }).host }), /at least 16/);
    await assert.rejects(createApp({ db, frontend: false, host: fakeHost({ apiToken: "short-token" }).host }), /at least 16/);
  });

  it("asks for nothing when the host sets no token", async () => {
    const open = await createApp({ db, frontend: false, host: fakeHost({ apiToken: undefined }).host });
    try {
      assert.equal((await open.inject({ method: "GET", url: "/api/host" })).statusCode, 200);
      assert.equal((await open.inject({ method: "GET", url: "/api/transactions/txn" })).statusCode, 200);
    } finally { await open.close(); }
  });
});
