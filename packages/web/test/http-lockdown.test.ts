import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { errorCodes, type FastifyInstance } from "fastify";
import type { ClassificationProvider } from "@saldo/engine/classification-provider";

// The API is unauthenticated by design,
// so it must refuse requests a browser could send on behalf of another site:
// DNS rebinding (foreign Host), cross-origin calls (foreign Origin), and
// "simple" cross-site POSTs that need no CORS preflight.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The child scripts import by file URL: in a bare Windows path the drive letter would be read as a URL scheme.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-http-lockdown-"));
// Keep every config path away from the owner's real ledger.
process.env.SALDO_HOME = workDir;

const { createApp } = await import("../src/app.js");
const { openEngineDatabase } = await import("@saldo/engine/database");
const { createCategory } = await import("@saldo/core/categories");
const { createChangeBatch, getChangeBatch } = await import("@saldo/core/changes");

const marker = { "x-saldo-request": "1" };

describe("local HTTP API lockdown", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  before(async () => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('txn', 'bank', '2026-08-01', 'Invented Bakery', -20, 'Shopping', 'DEBIT', 'POSTED', '{}', '2026-08-01')").run();
    createCategory(db, "Shopping", "imported"); createCategory(db, "Groceries");
    app = await createApp({ db, frontend: false });
  });
  after(async () => {
    await app.close(); db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const draftBatch = () => createChangeBatch(db, { title: "Recategorize bakery", source: "dashboard",
    changes: [{ transactionId: "txn", category: "Groceries" }] }).id as string;

  it("serves an ordinary GET from loopback, whatever the port", async () => {
    // inject defaults Host to localhost:80; the Vite proxy keeps 127.0.0.1:5173.
    assert.equal((await app.inject({ method: "GET", url: "/api/health" })).statusCode, 200);
    for (const host of ["127.0.0.1:4310", "localhost:5173", "LOCALHOST", "[::1]:4310", "127.0.0.1"]) {
      const response = await app.inject({ method: "GET", url: "/api/transactions/txn", headers: { host } });
      assert.equal(response.statusCode, 200, host);
    }
    const sameOrigin = await app.inject({ method: "GET", url: "/api/health", headers: { host: "127.0.0.1:5173", origin: "http://127.0.0.1:5173" } });
    assert.equal(sameOrigin.statusCode, 200);
  });

  it("rejects a DNS-rebinding request whose Host is not loopback", async () => {
    for (const host of ["rebind.invalid:4310", "rebind.invalid", "127.0.0.1.rebind.invalid:4310", "10.0.0.7:4310"]) {
      const response = await app.inject({ method: "GET", url: "/api/transactions/txn", headers: { host } });
      assert.equal(response.statusCode, 403, host);
      assert.doesNotMatch(response.body, /Invented Bakery/);
    }
  });

  it("rejects a request carrying a foreign Origin", async () => {
    for (const origin of ["http://attacker.invalid", "http://127.0.0.1.attacker.invalid:4310", "null"]) {
      const read = await app.inject({ method: "GET", url: "/api/transactions/txn", headers: { origin } });
      assert.equal(read.statusCode, 403, origin);
      assert.doesNotMatch(read.body, /Invented Bakery/);
    }
    const id = draftBatch();
    const write = await app.inject({ method: "POST", url: `/api/change-batches/${id}/apply`, headers: { ...marker, origin: "http://attacker.invalid" } });
    assert.equal(write.statusCode, 403);
    assert.equal(getChangeBatch(db, id)?.status, "draft");
  });

  it("rejects a body-less cross-site-style POST, and accepts it with the request marker", async () => {
    const id = draftBatch();
    // What a hostile page's <form method=post> or fetch(..., {mode: "no-cors"}) sends.
    const forged = await app.inject({ method: "POST", url: `/api/change-batches/${id}/apply` });
    assert.equal(forged.statusCode, 403);
    assert.equal(getChangeBatch(db, id)?.status, "draft");
    const textPlain = await app.inject({ method: "POST", url: `/api/change-batches/${id}/apply`, headers: { "content-type": "text/plain" }, payload: "x" });
    assert.equal(textPlain.statusCode, 403);
    assert.equal(getChangeBatch(db, id)?.status, "draft");

    const applied = await app.inject({ method: "POST", url: `/api/change-batches/${id}/apply`, headers: marker });
    assert.equal(applied.statusCode, 200);
    assert.equal(applied.json().status, "applied");
    assert.equal((await app.inject({ method: "POST", url: `/api/change-batches/${id}/undo` })).statusCode, 403);
    assert.equal(getChangeBatch(db, id)?.status, "applied");
    assert.equal((await app.inject({ method: "POST", url: `/api/change-batches/${id}/undo`, headers: marker })).json().status, "undone");
  });

  it("rejects every unmarked mutating method, including routes with no body", async () => {
    const cases: Array<{ method: "POST" | "PATCH" | "DELETE"; url: string }> = [
      { method: "POST", url: "/api/classification/reviews/invented-review/undo" },
      { method: "DELETE", url: "/api/transactions/txn/override" },
      { method: "DELETE", url: "/api/plan/assignments/txn" },
      { method: "PATCH", url: "/api/transactions/txn" },
    ];
    for (const { method, url } of cases) {
      assert.equal((await app.inject({ method, url })).statusCode, 403, `${method} ${url}`);
    }
  });

  it("accepts the explicitly configured host name", async () => {
    const configured = await createApp({ db, frontend: false, allowedHosts: ["saldo-box.invalid"] });
    try {
      const ok = await configured.inject({ method: "GET", url: "/api/health", headers: { host: "saldo-box.invalid:4310", origin: "http://saldo-box.invalid:4310" } });
      assert.equal(ok.statusCode, 200);
      assert.equal((await configured.inject({ method: "GET", url: "/api/health", headers: { host: "other.invalid:4310" } })).statusCode, 403);
    } finally { await configured.close(); }
  });
});

// Fastify answers a request it refuses (a malformed body, a missing
// Content-Type) with an error tagged 4xx; the same tag on an error from inside
// one of our handlers is a dependency's, not the client's. Walking Fastify's
// whole error table means a code added by an upgrade is covered too.
describe("HTTP error classification", () => {
  const raisedByFastify = Object.entries(errorCodes).map(([name, Code]) => ({ name, error: new Code("a", "b", "c") as Error & { statusCode: number; code: string } }))
    .filter(({ error }) => error.statusCode >= 400 && error.statusCode < 500);
  let db: Database.Database;
  let app: FastifyInstance;
  let raise: Error | undefined;
  before(async () => {
    db = openEngineDatabase(":memory:");
    const classificationProvider: ClassificationProvider = { id: "invented-upstream", version: "1",
      get readiness(): ClassificationProvider["readiness"] { throw raise ?? new Error("no error to raise"); }, classify: async () => { throw new Error("not used"); } };
    app = await createApp({ db, frontend: false, classificationProvider });
    // Body parsing is where Fastify raises its own request errors, before any handler of ours runs.
    app.addContentTypeParser("application/x-invented-refusal", (_request, _payload, done) => done(raise ?? new Error("no error to raise"), undefined));
  });
  after(async () => { await app.close(); db.close(); });

  it("covers every 4xx error Fastify defines", () => {
    assert.ok(raisedByFastify.some(({ name }) => name === "FST_ERR_ROUTE_MISSING_CONTENT_TYPE"), raisedByFastify.map(({ name }) => name).join(", "));
    assert.ok(raisedByFastify.length >= 10);
  });

  it("keeps the status of a 4xx raised before one of our handlers starts", async () => {
    for (const { name, error } of [...raisedByFastify, { name: "a status-only refusal", error: Object.assign(new Error("Precondition failed"), { statusCode: 412, code: "" }) }]) {
      raise = error;
      const response = await app.inject({ method: "POST", url: "/api/categories", headers: { ...marker, "content-type": "application/x-invented-refusal" }, payload: "x" });
      assert.deepEqual([response.statusCode, response.json()], [error.statusCode, { error: "Invalid request" }], name);
    }
  });

  it("answers 500 for the same errors raised from inside one of our handlers", async () => {
    for (const { name, error } of raisedByFastify) {
      raise = error;
      const response = await app.inject({ method: "GET", url: "/api/classification/review?from=2026-08-01&to=2026-08-31" });
      assert.equal(response.statusCode, 500, name);
    }
  });
});

describe("server logging", () => {
  it("does not write request URLs, IDs or bodies, but still logs errors", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-http-log-"));
    try {
      // A ledger missing a table the plan reads gives a genuine server error
      // without a route that exists only for this test.
      const databasePath = path.join(dir, "finance.db");
      const broken = openEngineDatabase(databasePath);
      broken.exec("DROP TABLE plan_series");
      broken.close();
      // The real server logs only when it owns its database file, so run one in
      // a child process and read what it writes to stdout.
      const script = path.join(dir, "run.mts");
      fs.writeFileSync(script, `
const { createApp } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src", "app.ts")).href)});
const app = await createApp({ databasePath: ${JSON.stringify(databasePath)}, frontend: false });
const headers = { "x-saldo-request": "1" };
const responses = [
  await app.inject({ method: "GET", url: "/api/activity?search=InventedSearchTermQx" }),
  await app.inject({ method: "GET", url: "/api/transactions/invented-id-qx" }),
  await app.inject({ method: "POST", url: "/api/categories", headers, payload: { name: "InventedBodyQx".repeat(10) } }),
  await app.inject({ method: "POST", url: "/api/categories", headers: { ...headers, "content-type": "application/json" }, payload: "{InventedJsonQx" }),
  await app.inject({ method: "POST", url: "/api/categories", headers: { ...headers, "content-type": "application/x-invented" }, payload: "InventedMediaQx" }),
  await app.inject({ method: "POST", url: "/api/categories", headers: { ...headers, "content-type": "application/json" }, payload: JSON.stringify({ name: "InventedLargeQx".repeat(1_100_000) }) }),
  await app.inject({ method: "POST", url: "/api/change-batches/invented-batch-qx/apply", headers }),
  await app.inject({ method: "GET", url: "/api/activity?search=InventedRebindQx", headers: { host: "rebind.invalid" } }),
  await app.inject({ method: "GET", url: "/api/plan?month=2026-08&search=InventedServerQx" }),
];
await app.close();
process.stderr.write("STATUSES " + JSON.stringify(responses.map((response) => response.statusCode)) + "\\n");
process.stderr.write("BODIES " + JSON.stringify([3, 4, 5].map((index) => responses[index].json())) + "\\n");
`);
      const result = spawnSync(process.execPath, ["--import", "tsx", script], {
        cwd: repoRoot, encoding: "utf8", timeout: 60_000,
        env: { ...process.env, SALDO_HOME: dir },
      });
      assert.equal(result.status, 0, result.stderr);
      // Fastify's own refusals (malformed JSON, unsupported media type, a body
      // over the limit) are client errors, not server failures.
      assert.match(result.stderr, /STATUSES \[200,404,400,400,415,413,404,403,500\]/);
      assert.match(result.stderr, /BODIES \[(\{"error":"Invalid request"\},?){3}\]/);
      const output = result.stdout + result.stderr;
      for (const secret of ["InventedSearchTermQx", "invented-id-qx", "InventedBodyQx", "InventedJsonQx", "InventedMediaQx", "InventedLargeQx", "invented-batch-qx", "InventedRebindQx", "InventedServerQx"]) {
        assert.doesNotMatch(output, new RegExp(secret, "i"), `${secret} reached the log`);
      }
      const entries = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const errors = entries.filter((entry) => Number(entry.level) >= 50);
      assert.equal(errors.length, 1, result.stdout);
      assert.deepEqual([errors[0].route, errors[0].statusCode], ["/api/plan", 500]);
      assert.match(String((errors[0].err as { message?: string }).message), /no such table: plan_series/);
      assert.ok((errors[0].err as { stack?: string }).stack, "a server error is logged with its stack");
      const warnings = entries.filter((entry) => entry.level === 40).map(({ route, code, statusCode, reason }) => ({ route, code, statusCode, reason: reason === undefined ? undefined : "set" }));
      assert.deepEqual(warnings, [
        { route: "/api/categories", code: "ZodError", statusCode: 400, reason: undefined },
        { route: "/api/categories", code: "FST_ERR_CTP_INVALID_JSON_BODY", statusCode: 400, reason: undefined },
        { route: "/api/categories", code: "FST_ERR_CTP_INVALID_MEDIA_TYPE", statusCode: 415, reason: undefined },
        { route: "/api/categories", code: "FST_ERR_CTP_BODY_TOO_LARGE", statusCode: 413, reason: undefined },
        { route: "/api/change-batches/:id/apply", code: "NOT_FOUND", statusCode: 404, reason: undefined },
        { route: undefined, code: undefined, statusCode: undefined, reason: "set" },
      ]);
      // A rejected request is logged with its code only, never the error.
      assert.ok(entries.filter((entry) => entry.level === 40).every((entry) => entry.err === undefined), result.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs the framework's and the static plugin's refusals as client errors, by code", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-http-log-"));
    try {
      const databasePath = path.join(dir, "finance.db");
      openEngineDatabase(databasePath).close();
      // The dashboard is served from webConfig.frontendPath; point it at a small directory of our own.
      const frontend = path.join(dir, "frontend");
      fs.mkdirSync(frontend);
      fs.writeFileSync(path.join(frontend, "index.html"), "<!doctype html><title>Invented</title>\n");
      const script = path.join(dir, "run.mts");
      fs.writeFileSync(script, `
const { webConfig } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src", "config.ts")).href)});
webConfig.frontendPath = ${JSON.stringify(frontend)};
const { createApp } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src", "app.ts")).href)});
const app = await createApp({ databasePath: ${JSON.stringify(databasePath)} });
const responses = [
  await app.inject({ method: "GET", url: "/index.html" }),
  await app.inject({ method: "QUERY", url: "/api/health" }),
  await app.inject({ method: "GET", url: "/index.html", headers: { "if-match": '"invented-etag-qx"' } }),
  await app.inject({ method: "GET", url: "/index.html", headers: { range: "bytes=5000-6000" } }),
];
await app.close();
process.stderr.write("STATUSES " + JSON.stringify(responses.map((response) => response.statusCode)) + "\\n");
process.stderr.write("BODIES " + JSON.stringify(responses.slice(1).map((response) => response.json())) + "\\n");
process.stderr.write("CONTENT-RANGE " + JSON.stringify(responses.map((response) => response.headers["content-range"] ?? null)) + "\\n");
`);
      const result = spawnSync(process.execPath, ["--import", "tsx", script], {
        cwd: repoRoot, encoding: "utf8", timeout: 60_000,
        env: { ...process.env, SALDO_HOME: dir },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /STATUSES \[200,400,412,416\]/);
      assert.match(result.stderr, /BODIES \[(\{"error":"Invalid request"\},?){3}\]/);
      // A 416 names the file's length (39 bytes above), as RFC 9110 asks.
      assert.match(result.stderr, /CONTENT-RANGE \[null,null,null,"bytes \*\/39"\]/);
      assert.doesNotMatch(result.stdout + result.stderr, /invented-etag-qx/);
      const entries = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(entries.filter((entry) => Number(entry.level) >= 50), [], result.stdout);
      const warnings = entries.filter((entry) => entry.level === 40);
      assert.deepEqual(warnings.map(({ method, route, code, statusCode }) => ({ method, route, code, statusCode })), [
        { method: "QUERY", route: "unmatched", code: "FST_ERR_ROUTE_MISSING_CONTENT_TYPE", statusCode: 400 },
        { method: "GET", route: "/index.html", code: "HTTP_412", statusCode: 412 },
        { method: "GET", route: "/index.html", code: "HTTP_416", statusCode: 416 },
      ]);
      assert.ok(warnings.every((entry) => entry.err === undefined), result.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a dependency's error tagged with a 4xx status as a server failure", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-http-log-"));
    try {
      const databasePath = path.join(dir, "finance.db");
      openEngineDatabase(databasePath).close();
      // A provider whose upstream credentials were refused: the request itself
      // is valid, so its 401 and code must not reach the client as a refusal.
      const script = path.join(dir, "run.mts");
      fs.writeFileSync(script, `
const { createApp } = await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src", "app.ts")).href)});
const classificationProvider = { id: "invented-upstream", version: "1",
  get readiness() { throw Object.assign(new Error("Upstream credentials refused"), { statusCode: 401, code: "INVENTED_UPSTREAM_AUTH" }); },
  classify: async () => { throw new Error("not used"); } };
const app = await createApp({ databasePath: ${JSON.stringify(databasePath)}, frontend: false, classificationProvider });
const response = await app.inject({ method: "GET", url: "/api/classification/review?from=2026-08-01&to=2026-08-31" });
await app.close();
process.stderr.write("RESPONSE " + JSON.stringify([response.statusCode, response.json()]) + "\\n");
`);
      const result = spawnSync(process.execPath, ["--import", "tsx", script], {
        cwd: repoRoot, encoding: "utf8", timeout: 60_000,
        env: { ...process.env, SALDO_HOME: dir },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /RESPONSE \[500,\{"error":"Upstream credentials refused"\}\]/);
      const entries = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const errors = entries.filter((entry) => Number(entry.level) >= 50);
      assert.equal(errors.length, 1, result.stdout);
      assert.deepEqual([errors[0].route, errors[0].statusCode, errors[0].code], ["/api/classification/review", 500, undefined]);
      assert.equal((errors[0].err as { code?: string }).code, "INVENTED_UPSTREAM_AUTH");
      assert.deepEqual(entries.filter((entry) => entry.level === 40), [], result.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
