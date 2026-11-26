import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";

// The API is unauthenticated by design,
// so it must refuse requests a browser could send on behalf of another site:
// DNS rebinding (foreign Host), cross-origin calls (foreign Origin), and
// "simple" cross-site POSTs that need no CORS preflight.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

describe("server logging", () => {
  it("does not write request URLs, IDs or bodies, but still logs errors", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-http-log-"));
    try {
      // The real server logs only when it owns its database file, so run one in
      // a child process and read what it writes to stdout.
      const script = path.join(dir, "run.mts");
      fs.writeFileSync(script, `
const { createApp } = await import(${JSON.stringify(path.join(repoRoot, "src", "app.ts"))});
const app = await createApp({ databasePath: ${JSON.stringify(path.join(dir, "finance.db"))}, frontend: false });
const headers = { "x-saldo-request": "1" };
const statuses = [
  (await app.inject({ method: "GET", url: "/api/activity?search=InventedSearchTermQx" })).statusCode,
  (await app.inject({ method: "GET", url: "/api/transactions/invented-id-qx" })).statusCode,
  (await app.inject({ method: "POST", url: "/api/categories", headers, payload: { name: "InventedBodyQx".repeat(10) } })).statusCode,
  (await app.inject({ method: "POST", url: "/api/categories", headers: { ...headers, "content-type": "application/json" }, payload: "{InventedJsonQx" })).statusCode,
  (await app.inject({ method: "POST", url: "/api/change-batches/invented-batch-qx/apply", headers })).statusCode,
  (await app.inject({ method: "GET", url: "/api/activity?search=InventedRebindQx", headers: { host: "rebind.invalid" } })).statusCode,
];
await app.close();
process.stderr.write("STATUSES " + JSON.stringify(statuses) + "\\n");
`);
      const result = spawnSync(process.execPath, ["--import", "tsx", script], {
        cwd: repoRoot, encoding: "utf8", timeout: 60_000,
        env: { ...process.env, SALDO_HOME: dir },
      });
      assert.equal(result.status, 0, result.stderr);
      // Malformed JSON answering 500 predates this test; it is the server-error case here.
      assert.match(result.stderr, /STATUSES \[200,404,400,500,404,403\]/);
      const output = result.stdout + result.stderr;
      for (const secret of ["InventedSearchTermQx", "invented-id-qx", "InventedBodyQx", "InventedJsonQx", "invented-batch-qx", "InventedRebindQx"]) {
        assert.doesNotMatch(output, new RegExp(secret, "i"), `${secret} reached the log`);
      }
      const entries = result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const errors = entries.filter((entry) => Number(entry.level) >= 50);
      assert.equal(errors.length, 1, result.stdout);
      assert.equal(errors[0].route, "/api/categories");
      assert.match(String((errors[0].err as { message?: string }).message), /not valid JSON/);
      const warnings = entries.filter((entry) => entry.level === 40).map(({ route, code, reason }) => ({ route, code, reason: reason === undefined ? undefined : "set" }));
      assert.deepEqual(warnings, [
        { route: "/api/categories", code: "ZodError", reason: undefined },
        { route: "/api/change-batches/:id/apply", code: "NOT_FOUND", reason: undefined },
        { route: undefined, code: undefined, reason: "set" },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
