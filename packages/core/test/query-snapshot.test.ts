import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { createCategory } from "../src/categories.js";
import { openDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";
import { runSafeQuery } from "../src/query.js";
import type { ProbeData } from "./fixtures/safe-query-probe.js";

type ProbeMessage = {
  type: string; phase?: string; rows?: unknown[]; written?: boolean; connections?: number; open?: number;
  snapshot?: { latestSyncAt: string | null; dataThrough: string | null; tableCounts: Record<string, number> };
};

/** Runs the safe-query worker body under the probe and collects every message it posts. */
function probeWorker(databasePath: string, sql: string, probe: ProbeData, redact = false): Promise<ProbeMessage[]> {
  return new Promise((resolve, reject) => {
    const messages: ProbeMessage[] = [];
    const worker = new Worker(new URL("./fixtures/safe-query-probe.ts", import.meta.url), {
      workerData: { kind: "saldo-safe-query", databasePath, sql, maxRows: 500, redact, probe },
    });
    worker.on("message", (message: ProbeMessage) => messages.push(message));
    worker.on("error", reject);
    worker.on("exit", (code) => code === 0 ? resolve(messages) : reject(new Error(`probe worker exited with ${code}`)));
  });
}

function seedLedger(databasePath: string) {
  const db = openDatabase(databasePath);
  db.prepare(`INSERT INTO items (id, connector_name, client_user_id, raw_json, synced_at) VALUES ('item-a', 'Example Bank', 'client-a', '{}', '2026-09-01')`).run();
  const account = db.prepare(`INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at)
    VALUES (?, 'item-a', ?, ?, ?, ?, 'BRL', '{}', '2026-09-01')`);
  account.run("checking", "BANK", "CHECKING_ACCOUNT", "Checking", 900);
  account.run("card", "CREDIT", "CREDIT_CARD", "Card", -40);
  const transaction = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name,
    transaction_type, status, payment_data_json, raw_json, synced_at) VALUES (?, ?, ?, ?, ?, 'BRL', ?, 'DEBIT', 'POSTED', '{}', '{}', '2026-09-01')`);
  transaction.run("bakery", "checking", "2026-08-10", "Sample Bakery", -17, "Groceries");
  transaction.run("bookshop", "card", "2026-08-12", "Sample Books", 40, "Leisure");
  transaction.run("market", "checking", "2026-08-14", "Sample Market", -30, "Groceries");
  for (const name of ["Groceries", "Leisure"]) createCategory(db, name, "imported");
  db.prepare(`INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-09-01T08:00:00Z', '2026-09-01T08:01:00Z', 'completed', '["item-a"]')`).run();
  db.close();
}

// What a sync that lands mid-snapshot commits: a new account, a transaction
// paid to a party the snapshot has never seen, and a newer sync run.
const CONCURRENT_SYNC = `
  INSERT INTO accounts (id, item_id, type, subtype, name, balance, currency_code, raw_json, synced_at)
    VALUES ('savings', 'item-a', 'BANK', 'SAVINGS_ACCOUNT', 'Savings', 50, 'BRL', '{}', '2026-09-02');
  INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code, category_name,
    transaction_type, operation_type, status, payment_data_json, raw_json, synced_at)
    VALUES ('late-arrival', 'checking', '2026-09-02', 'Pagamento Quentin Placeholder', -25, 'BRL', 'Groceries', 'DEBIT', 'PIX', 'POSTED',
      '{"receiver":{"name":"Quentin Placeholder","documentNumber":{"type":"CPF","value":"00000000000"}}}', '{}', '2026-09-02');
  INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-09-02T08:00:00Z', '2026-09-02T08:01:00Z', 'completed', '["item-a"]');
`;

// The descriptions carry the late party's name if the redaction names and the
// copied rows ever came from different revisions: no "Pix enviado" prefix, so
// only the name list, not the person-name heuristic, can mask it.
const REVISION_SQL = `SELECT (SELECT COUNT(*) FROM transactions) AS transactions, (SELECT COUNT(*) FROM accounts) AS accounts,
  (SELECT SUM(transaction_count) FROM categories) AS categorised, transaction_count, account_count, completed_at, data_through,
  (SELECT group_concat(description, '|') FROM (SELECT description FROM transactions ORDER BY id)) AS descriptions FROM sync_status`;

describe("safe SQL snapshot consistency", () => {
  let tempDir: string;
  before(() => { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-query-snapshot-")); });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  for (const [label, writeBefore, redact] of [
    ["between the redaction-name lookup and the first table copy", "purchaseDate", true],
    ["between two table copies", "marketing_name", false],
    ["between the table copies and the receipt", "FROM sync_runs", false],
  ] as const) {
    it(`reflects one ledger revision when a sync commits ${label}`, async () => {
      const databasePath = path.join(tempDir, `${writeBefore.replace(/\W/g, "")}.db`);
      seedLedger(databasePath);
      const messages = await probeWorker(databasePath, REVISION_SQL, { writeBefore, writeSql: CONCURRENT_SYNC }, redact);
      const probe = messages.find((message) => message.type === "probe");
      assert.equal(probe?.written, true, "the concurrent write ran mid-snapshot");
      assert.ok(!JSON.stringify(messages).includes("Quentin"), "a name committed after the redaction lookup reached the snapshot");
      const receipt = messages.find((message) => message.type === "ready")?.snapshot;
      assert.deepEqual(messages.find((message) => message.type === "result")?.rows, [{ transactions: 3, accounts: 2, categorised: 3,
        transaction_count: 3, account_count: 2, completed_at: "2026-09-01T08:01:00Z", data_through: "2026-08-14",
        descriptions: "Sample Bakery|Sample Books|Sample Market" }]);
      assert.equal(receipt?.latestSyncAt, "2026-09-01T08:01:00Z");
      assert.equal(receipt?.dataThrough, "2026-08-14");
      assert.equal(receipt?.tableCounts.transactions, 3);
      assert.equal(receipt?.tableCounts.accounts, 2);
      assert.equal(probe?.open, 0, "the worker left a connection open");
      // The write was not lost: the next snapshot sees it.
      const next = await runSafeQuery({ databasePath, sql: REVISION_SQL });
      assert.deepEqual(next.rows, [{ transactions: 4, accounts: 3, categorised: 4, transaction_count: 4, account_count: 3,
        completed_at: "2026-09-02T08:01:00Z", data_through: "2026-09-02", descriptions: "Sample Bakery|Sample Books|Pagamento Quentin Placeholder|Sample Market" }]);
    });
  }
});

describe("safe SQL snapshot build failure", () => {
  let tempDir: string;
  // The last value is how many connections the worker opens before failing.
  const cases: Array<[string, (file: string) => void, number]> = [
    ["the database file is missing", () => {}, 0],
    ["the file is a SQLite database but not a ledger", (file) => { const db = new Database(file); db.exec("CREATE TABLE notes (body TEXT)"); db.close(); }, 2],
    ["the file is not a SQLite database", (file) => fs.writeFileSync(file, "plain text, not a database\n".repeat(200)), 2],
  ];
  before(() => { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-query-broken-")); });
  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  for (const [label, prepare, connections] of cases) {
    it(`reports a sanitized snapshot error and closes every connection when ${label}`, async () => {
      const databasePath = path.join(tempDir, `${label.replace(/\W/g, "-")}.db`);
      prepare(databasePath);
      await assert.rejects(runSafeQuery({ databasePath, sql: "SELECT id FROM transactions" }), (error: unknown) => {
        assert.ok(error instanceof SaldoError);
        assert.equal(error.code, "UNEXPECTED_ERROR");
        assert.equal(error.message, "Could not build the safe query snapshot.");
        assert.ok(error.details === undefined || Object.keys(error.details as object).join() === "sqliteCode", "details carry only the SQLite code");
        const exposed = JSON.stringify({ message: error.message, details: error.details });
        for (const leak of [tempDir, path.basename(databasePath), "SELECT", "FROM", "no such"]) assert.ok(!exposed.includes(leak), `snapshot error leaked ${leak}`);
        return true;
      });
      const messages = await probeWorker(databasePath, "SELECT id FROM transactions", {});
      assert.deepEqual(messages.filter((message) => message.type !== "probe").map((message) => [message.type, message.phase]), [["error", "snapshot"]]);
      const probe = messages.find((message) => message.type === "probe");
      assert.equal(probe?.connections, connections);
      assert.equal(probe?.open, 0, "the worker left a connection open");
      assert.equal(fs.existsSync(databasePath), label !== "the database file is missing", "a missing ledger was created");
    });
  }

  it("closes the ledger connection when the in-memory snapshot cannot be opened", async () => {
    const databasePath = path.join(tempDir, "no-memory.db");
    seedLedger(databasePath);
    const messages = await probeWorker(databasePath, "SELECT id FROM transactions", { failMemoryOpen: true });
    assert.deepEqual(messages.filter((message) => message.type !== "probe").map((message) => [message.type, message.phase]), [["error", "snapshot"]]);
    const probe = messages.find((message) => message.type === "probe");
    assert.equal(probe?.connections, 1);
    assert.equal(probe?.open, 0, "the worker left the ledger connection open");
  });
});
